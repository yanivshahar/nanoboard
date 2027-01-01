/**
 * CTC greedy + prefix beam search decoding and LaTeX detokenization.
 * Mirrors `nanoboard_ink/vocab.py` and `nanoboard_ink/evaluate.py`.
 */

const NEG_INF = -1e30;

function logAddExp(a, b) {
  if (a <= NEG_INF / 2) return b;
  if (b <= NEG_INF / 2) return a;
  if (a > b) return a + Math.log1p(Math.exp(b - a));
  return b + Math.log1p(Math.exp(a - b));
}

/**
 * Exact CTC greedy decode: collapse consecutive repeats FIRST, drop blank SECOND.
 * @param {Float32Array} logits Flat [tOut * vocabSize]
 * @param {number} tOut
 * @param {number} vocabSize
 * @param {number} [blankId=0]
 * @returns {number[]}
 */
export function ctcGreedyDecode(logits, tOut, vocabSize, blankId = 0) {
  const out = [];
  let prev = -1;
  for (let t = 0; t < tOut; t++) {
    const base = t * vocabSize;
    let bestId = 0;
    let bestVal = logits[base];
    for (let v = 1; v < vocabSize; v++) {
      const val = logits[base + v];
      if (val > bestVal) {
        bestVal = val;
        bestId = v;
      }
    }
    if (bestId !== prev) {
      if (bestId !== blankId) out.push(bestId);
      prev = bestId;
    }
  }
  return out;
}

/**
 * Fast CTC prefix beam search returning top-K distinct hypotheses with log-probabilities.
 * Prunes to top-8 tokens per timestep for sub-millisecond mobile decoding.
 *
 * @param {Float32Array} logits
 * @param {number} tOut
 * @param {number} vocabSize
 * @param {number} [beamWidth=5]
 * @param {number} [blankId=0]
 * @returns {Array<{ ids: number[], logProb: number }>}
 */
export function ctcPrefixBeamSearch(logits, tOut, vocabSize, beamWidth = 5, blankId = 0) {
  if (tOut <= 0) return [{ ids: [], logProb: 0 }];

  const TOP_K = Math.min(8, vocabSize);
  /** @type {Map<string, { ids: number[], pB: number, pNb: number }>} */
  let beams = new Map([['', { ids: [], pB: 0, pNb: NEG_INF }]]);

  const topIds = new Int32Array(TOP_K);
  const topVals = new Float32Array(TOP_K);

  for (let t = 0; t < tOut; t++) {
    const base = t * vocabSize;
    // Compute log-softmax normalization constant
    let maxL = logits[base];
    for (let v = 1; v < vocabSize; v++) {
      if (logits[base + v] > maxL) maxL = logits[base + v];
    }
    let sumExp = 0;
    for (let v = 0; v < vocabSize; v++) {
      sumExp += Math.exp(logits[base + v] - maxL);
    }
    const logZ = maxL + Math.log(sumExp);

    // Find top-K tokens (always include blankId)
    topVals.fill(NEG_INF);
    topIds.fill(-1);
    for (let v = 0; v < vocabSize; v++) {
      const lp = logits[base + v] - logZ;
      if (lp > topVals[TOP_K - 1]) {
        let pos = TOP_K - 1;
        while (pos > 0 && lp > topVals[pos - 1]) {
          topVals[pos] = topVals[pos - 1];
          topIds[pos] = topIds[pos - 1];
          pos--;
        }
        topVals[pos] = lp;
        topIds[pos] = v;
      }
    }
    let hasBlank = false;
    for (let k = 0; k < TOP_K; k++) {
      if (topIds[k] === blankId) hasBlank = true;
    }
    const lpBlank = logits[base + blankId] - logZ;

    /** @type {Map<string, { ids: number[], pB: number, pNb: number }>} */
    const nextBeams = new Map();

    const addBeam = (key, ids, pBAdd, pNbAdd) => {
      let entry = nextBeams.get(key);
      if (!entry) {
        entry = { ids, pB: NEG_INF, pNb: NEG_INF };
        nextBeams.set(key, entry);
      }
      if (pBAdd > NEG_INF / 2) entry.pB = logAddExp(entry.pB, pBAdd);
      if (pNbAdd > NEG_INF / 2) entry.pNb = logAddExp(entry.pNb, pNbAdd);
    };

    for (const [key, b] of beams.entries()) {
      const pTotal = logAddExp(b.pB, b.pNb);
      const lastId = b.ids.length > 0 ? b.ids[b.ids.length - 1] : -1;

      // Blank extension
      addBeam(key, b.ids, pTotal + lpBlank, NEG_INF);

      // Non-blank top-K extensions
      for (let k = 0; k < TOP_K; k++) {
        const tok = topIds[k];
        if (tok < 0 || tok === blankId) continue;
        const lp = topVals[k];
        if (tok === lastId) {
          // Repeated token without blank stays on same prefix
          addBeam(key, b.ids, NEG_INF, b.pNb + lp);
          // Repeated token separated by blank extends prefix
          const newIds = b.ids.concat(tok);
          addBeam(key ? `${key},${tok}` : String(tok), newIds, NEG_INF, b.pB + lp);
        } else {
          const newIds = b.ids.concat(tok);
          addBeam(key ? `${key},${tok}` : String(tok), newIds, NEG_INF, pTotal + lp);
        }
      }
    }

    // Prune to top beamWidth
    const sorted = Array.from(nextBeams.entries())
      .map(([k, v]) => ({ k, v, score: logAddExp(v.pB, v.pNb) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, beamWidth);

    beams = new Map();
    for (const item of sorted) {
      beams.set(item.k, item.v);
    }
    void hasBlank;
  }

  return Array.from(beams.values())
    .map((b) => ({ ids: b.ids, logProb: logAddExp(b.pB, b.pNb) }))
    .sort((a, b) => b.logProb - a.logProb);
}

/**
 * Join decoded token IDs into a clean LaTeX string (mirrors Python `detokenize_latex`).
 * @param {number[]} ids
 * @param {string[]} vocab
 * @returns {string}
 */
export function decodeTokenIds(ids, vocab) {
  const parts = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id <= 1 || id >= vocab.length) continue; // skip <blank>=0, <unk>=1
    const tok = vocab[id];
    if (!tok || tok === '<blank>' || tok === '<unk>') continue;
    if (parts.length > 0) {
      const prev = parts[parts.length - 1];
      const prevIsAlphaCmd =
        prev.startsWith('\\') && prev.length > 1 && /^[a-zA-Z]+$/.test(prev.slice(1));
      const currStartsAlnum = /^[a-zA-Z0-9]/.test(tok[0]);
      if (prevIsAlphaCmd && currStartsAlnum) {
        parts.push(' ');
      }
    }
    parts.push(tok);
  }
  return parts.join('');
}
