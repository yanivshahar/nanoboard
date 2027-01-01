/**
 * Zero-dependency browser runtime for `SubStrokeBiGRUCTC` (`NBIN` v1).
 *
 * Implements:
 * - Low-level kernels (`parseNbinBundle`, `runInference`) matching PyTorch dequantized
 *   logits to `< 1e-4` using only 5 ops (`Conv1d`, `LayerNorm`, `SiLU`, `GRUCell`, `Linear`).
 * - Uniform Math Ink runtime adapter (`ARCH_TYPE`, `parseModel`, `recognize`) so `worker.js`
 *   stays completely architecture-agnostic as new model families are added.
 */

import { strokesToFeatures } from '../features.js';
import { ctcPrefixBeamSearch, decodeTokenIds } from '../decoder.js';
import { orderStrokesSpatially } from '../geometry.js?v=13';
import { scoreLatexSyntax } from '../mathAst.js?v=27';

export const ARCH_TYPE = 'SubStrokeBiGRUCTC';

const NBIN_MAGIC = 'NBIN';
const LN_EPS = 1e-5;

/**
 * Parse and pre-dequantize an `NBIN` v1 ArrayBuffer using its `manifest.json`.
 * @param {ArrayBuffer} buffer
 * @param {any} manifest
 */
export function parseNbinBundle(buffer, manifest) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 16) {
    throw new Error('Invalid NBIN buffer: shorter than 16-byte header');
  }
  const magic =
    String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const version = view.getUint32(4, true);
  const numTensors = view.getUint32(8, true);

  if (magic !== NBIN_MAGIC || version !== 1) {
    throw new Error(`Invalid NBIN header: magic=${magic}, version=${version}`);
  }
  if (numTensors !== manifest.tensors.length) {
    throw new Error(`NBIN tensor count mismatch: header=${numTensors}, manifest=${manifest.tensors.length}`);
  }

  /** @type {Map<string, { data: Int8Array | Float32Array, shape: number[], dtype: string, scaleTensor?: string }>} */
  const raw = new Map();
  for (const entry of manifest.tensors) {
    const arr =
      entry.dtype === 'i8'
        ? new Int8Array(buffer, entry.offset, entry.byte_len)
        : new Float32Array(buffer, entry.offset, entry.byte_len / 4);
    raw.set(entry.name, {
      data: arr,
      shape: entry.shape,
      dtype: entry.dtype,
      scaleTensor: entry.scale_tensor,
    });
  }

  /** @type {Map<string, { data: Float32Array, shape: number[] }>} */
  const tensors = new Map();
  for (const [name, item] of raw.entries()) {
    if (name.endsWith('.scale')) continue;
    if (item.dtype === 'i8') {
      const scaleEntry = raw.get(item.scaleTensor);
      if (!scaleEntry) throw new Error(`Missing scale tensor: ${item.scaleTensor}`);
      const q = /** @type {Int8Array} */ (item.data);
      const scales = /** @type {Float32Array} */ (scaleEntry.data);
      const outCh = item.shape[0];
      const innerSize = q.length / outCh;
      const dq = new Float32Array(q.length);
      for (let o = 0; o < outCh; o++) {
        const sc = scales[o];
        const base = o * innerSize;
        for (let j = 0; j < innerSize; j++) {
          dq[base + j] = q[base + j] * sc;
        }
      }
      tensors.set(name, { data: dq, shape: item.shape });
    } else {
      tensors.set(name, { data: new Float32Array(item.data), shape: item.shape });
    }
  }

  const arch = manifest.arch;
  const stem = [];
  for (let i = 0; i < arch.stem_channels.length; i++) {
    const inCh = i === 0 ? arch.input_channels : arch.stem_channels[i - 1];
    const outCh = arch.stem_channels[i];
    const k = arch.stem_kernels[i];
    const s = arch.stem_strides[i];
    stem.push({
      inCh,
      outCh,
      kernel: k,
      stride: s,
      padding: k >> 1,
      weight: tensors.get(`stem.${i}.conv.weight`).data,
      bias: tensors.get(`stem.${i}.conv.bias`).data,
      lnWeight: tensors.get(`stem.${i}.norm.weight`).data,
      lnBias: tensors.get(`stem.${i}.norm.bias`).data,
    });
  }

  const gruLayers = [];
  for (let i = 0; i < arch.gru_layers; i++) {
    const inDim = i === 0 ? arch.stem_channels[arch.stem_channels.length - 1] : arch.gru_hidden * 2;
    const h = arch.gru_hidden;
    // Support both stacked (`encoder.{i}.weight_ih_l0`) and legacy (`encoder.weight_ih_l{i}`) names.
    const prefix = tensors.has(`encoder.${i}.weight_ih_l0`) ? `encoder.${i}.` : 'encoder.';
    const suffix = tensors.has(`encoder.${i}.weight_ih_l0`) ? 'l0' : `l${i}`;
    gruLayers.push({
      inDim,
      hidden: h,
      fwd: {
        wIh: tensors.get(`${prefix}weight_ih_${suffix}`).data,
        wHh: tensors.get(`${prefix}weight_hh_${suffix}`).data,
        bIh: tensors.get(`${prefix}bias_ih_${suffix}`).data,
        bHh: tensors.get(`${prefix}bias_hh_${suffix}`).data,
      },
      rev: {
        wIh: tensors.get(`${prefix}weight_ih_${suffix}_reverse`).data,
        wHh: tensors.get(`${prefix}weight_hh_${suffix}_reverse`).data,
        bIh: tensors.get(`${prefix}bias_ih_${suffix}_reverse`).data,
        bHh: tensors.get(`${prefix}bias_hh_${suffix}_reverse`).data,
      },
    });
  }

  return {
    arch,
    features: manifest.features,
    vocab: manifest.vocab,
    blankId: arch.blank_id ?? 0,
    stem,
    gruLayers,
    headNormWeight: tensors.get('head_norm.weight').data,
    headNormBias: tensors.get('head_norm.bias').data,
    headWeight: tensors.get('head.weight').data,
    headBias: tensors.get('head.bias').data,
  };
}

/**
 * 1D Conv (channel-last `[T, C]`) + LayerNorm + SiLU.
 * PyTorch conv weight layout is `[outCh, inCh, kernel]`.
 */
function runConvBlock(input, tIn, block) {
  const { inCh, outCh, kernel, stride, padding, weight, bias, lnWeight, lnBias } = block;
  const tOut = Math.floor((tIn + 2 * padding - kernel) / stride) + 1;
  const out = new Float32Array(tOut * outCh);

  for (let t = 0; t < tOut; t++) {
    const outBase = t * outCh;
    const inStart = t * stride - padding;

    // 1. Conv1d dot product
    for (let o = 0; o < outCh; o++) {
      let acc = bias[o];
      const wOutBase = o * inCh * kernel;
      for (let k = 0; k < kernel; k++) {
        const ti = inStart + k;
        if (ti < 0 || ti >= tIn) continue;
        const xBase = ti * inCh;
        for (let c = 0; c < inCh; c++) {
          acc += input[xBase + c] * weight[wOutBase + c * kernel + k];
        }
      }
      out[outBase + o] = acc;
    }

    // 2. LayerNorm + SiLU over channel axis
    let mean = 0;
    for (let o = 0; o < outCh; o++) mean += out[outBase + o];
    mean /= outCh;

    let varSum = 0;
    for (let o = 0; o < outCh; o++) {
      const d = out[outBase + o] - mean;
      varSum += d * d;
    }
    const invStd = 1.0 / Math.sqrt(varSum / outCh + LN_EPS);

    for (let o = 0; o < outCh; o++) {
      const normed = (out[outBase + o] - mean) * invStd * lnWeight[o] + lnBias[o];
      out[outBase + o] = normed / (1.0 + Math.exp(-normed));
    }
  }

  return { data: out, length: tOut };
}

/**
 * Single-direction GRU pass over `[T, inDim]` -> writes into `out` at `[t, outOffset .. outOffset + H)`.
 * Exact PyTorch `nn.GRU` equations (`gate_order = [r, z, n]`, separate `b_ih` and `b_hh`).
 */
function runGruDirection(input, tLen, inDim, hidden, params, reverse, out, outStride, outOffset) {
  const { wIh, wHh, bIh, bHh } = params;
  const hPrev = new Float32Array(hidden);
  const gatesI = new Float32Array(3 * hidden);
  const gatesH = new Float32Array(3 * hidden);
  const h2 = 2 * hidden;

  for (let step = 0; step < tLen; step++) {
    const t = reverse ? tLen - 1 - step : step;
    const xBase = t * inDim;

    for (let g = 0; g < 3 * hidden; g++) {
      let sumI = bIh[g];
      const wIBase = g * inDim;
      let j = 0;
      const inDim4 = inDim - (inDim % 4);
      for (; j < inDim4; j += 4) {
        sumI +=
          wIh[wIBase + j] * input[xBase + j] +
          wIh[wIBase + j + 1] * input[xBase + j + 1] +
          wIh[wIBase + j + 2] * input[xBase + j + 2] +
          wIh[wIBase + j + 3] * input[xBase + j + 3];
      }
      for (; j < inDim; j++) {
        sumI += wIh[wIBase + j] * input[xBase + j];
      }
      gatesI[g] = sumI;

      let sumH = bHh[g];
      const wHBase = g * hidden;
      let k = 0;
      const hidden4 = hidden - (hidden % 4);
      for (; k < hidden4; k += 4) {
        sumH +=
          wHh[wHBase + k] * hPrev[k] +
          wHh[wHBase + k + 1] * hPrev[k + 1] +
          wHh[wHBase + k + 2] * hPrev[k + 2] +
          wHh[wHBase + k + 3] * hPrev[k + 3];
      }
      for (; k < hidden; k++) {
        sumH += wHh[wHBase + k] * hPrev[k];
      }
      gatesH[g] = sumH;
    }

    const dstBase = t * outStride + outOffset;
    for (let i = 0; i < hidden; i++) {
      const r = 1.0 / (1.0 + Math.exp(-(gatesI[i] + gatesH[i])));
      const z = 1.0 / (1.0 + Math.exp(-(gatesI[hidden + i] + gatesH[hidden + i])));
      const n = Math.tanh(gatesI[h2 + i] + r * gatesH[h2 + i]);
      const hNext = (1.0 - z) * n + z * hPrev[i];
      hPrev[i] = hNext;
      out[dstBase + i] = hNext;
    }
  }
}

/**
 * Run full forward inference on `[length, 8]` Float32Array features.
 * @param {ReturnType<typeof parseNbinBundle>} model
 * @param {Float32Array} features
 * @param {number} length
 * @returns {{ logits: Float32Array, tOut: number, vocabSize: number }}
 */
export function runInference(model, features, length) {
  if (length <= 0) {
    return { logits: new Float32Array(0), tOut: 0, vocabSize: model.arch.vocab_size };
  }

  let curData = features;
  let curLen = length;
  for (let i = 0; i < model.stem.length; i++) {
    const res = runConvBlock(curData, curLen, model.stem[i]);
    curData = res.data;
    curLen = res.length;
  }

  for (let i = 0; i < model.gruLayers.length; i++) {
    const layer = model.gruLayers[i];
    const outStride = layer.hidden * 2;
    const biOut = new Float32Array(curLen * outStride);
    runGruDirection(curData, curLen, layer.inDim, layer.hidden, layer.fwd, false, biOut, outStride, 0);
    runGruDirection(
      curData,
      curLen,
      layer.inDim,
      layer.hidden,
      layer.rev,
      true,
      biOut,
      outStride,
      layer.hidden
    );
    curData = biOut;
  }

  const encDim = model.arch.gru_hidden * 2;
  const vocabSize = model.arch.vocab_size;
  const logits = new Float32Array(curLen * vocabSize);
  const normed = new Float32Array(encDim);
  const { headNormWeight, headNormBias, headWeight, headBias } = model;

  for (let t = 0; t < curLen; t++) {
    const srcBase = t * encDim;
    let mean = 0;
    for (let c = 0; c < encDim; c++) mean += curData[srcBase + c];
    mean /= encDim;

    let varSum = 0;
    for (let c = 0; c < encDim; c++) {
      const d = curData[srcBase + c] - mean;
      varSum += d * d;
    }
    const invStd = 1.0 / Math.sqrt(varSum / encDim + LN_EPS);
    for (let c = 0; c < encDim; c++) {
      normed[c] = (curData[srcBase + c] - mean) * invStd * headNormWeight[c] + headNormBias[c];
    }

    const outBase = t * vocabSize;
    const encDim4 = encDim - (encDim % 4);
    for (let v = 0; v < vocabSize; v++) {
      let acc = headBias[v];
      const wBase = v * encDim;
      let c = 0;
      for (; c < encDim4; c += 4) {
        acc +=
          headWeight[wBase + c] * normed[c] +
          headWeight[wBase + c + 1] * normed[c + 1] +
          headWeight[wBase + c + 2] * normed[c + 2] +
          headWeight[wBase + c + 3] * normed[c + 3];
      }
      for (; c < encDim; c++) {
        acc += headWeight[wBase + c] * normed[c];
      }
      logits[outBase + v] = acc;
    }
  }

  return { logits, tOut: curLen, vocabSize };
}

/**
 * Uniform runtime adapter: parse weights from an `ArrayBuffer` + `manifest.json`.
 * @param {ArrayBuffer} buffer
 * @param {any} manifest
 */
export function parseModel(buffer, manifest) {
  return parseNbinBundle(buffer, manifest);
}

/**
 * Uniform runtime adapter: recognize raw strokes and return syntax-ranked raw LaTeX candidates.
 * @param {ReturnType<typeof parseNbinBundle>} model
 * @param {Array<Array<[number, number]>>} strokes
 * @param {{ beamWidth?: number }} [opts]
 * @returns {{
 *   ranked: Array<{ raw: string, logProb: number, rankScore: number }>,
 *   pointCount: number,
 *   maxPoints: number,
 * }}
 */
export function recognize(model, strokes, opts = {}) {
  const maxPoints = model.features?.max_points || 512;
  if (!strokes || strokes.length === 0) {
    return { ranked: [], pointCount: 0, maxPoints };
  }

  // CTC benefits from guarded spatial stroke ordering; future 2D/order-invariant runtimes skip this.
  const orderedStrokes = orderStrokesSpatially(strokes);
  const { data: feats, length } = strokesToFeatures(orderedStrokes, model.features);
  const { logits, tOut, vocabSize } = runInference(model, feats, length);
  const beamWidth = Math.max(1, Math.min(10, opts.beamWidth || 8));
  const beams = ctcPrefixBeamSearch(logits, tOut, vocabSize, beamWidth, model.blankId);

  const ranked = beams
    .map((b) => {
      const raw = decodeTokenIds(b.ids, model.vocab);
      const syntaxPenalty = scoreLatexSyntax(raw);
      return { raw, logProb: b.logProb, rankScore: b.logProb + syntaxPenalty };
    })
    .sort((a, b) => b.rankScore - a.rankScore);

  return { ranked, pointCount: length, maxPoints };
}
