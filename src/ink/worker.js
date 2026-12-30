/**
 * Dedicated ES Module Web Worker for zero-UI-jank local strokes-to-LaTeX recognition.
 * Lazy-loads `./assets/manifest.json` + `./assets/model.bin` on first request.
 */

import { strokesToFeatures } from './features.js';
import { parseNbinBundle, runInference } from './runtime.js';
import { ctcPrefixBeamSearch, decodeTokenIds } from './decoder.js';
import { sanitizeLiveLatex, scoreLatexSyntax } from './mathAst.js?v=27';
import { orderStrokesSpatially } from './geometry.js?v=13';

/** @type {ReturnType<typeof parseNbinBundle> | null} */
let model = null;
/** @type {Promise<ReturnType<typeof parseNbinBundle>> | null} */
let loadPromise = null;

async function sha256Hex(arrayBuffer) {
  if (!self.crypto?.subtle) return null;
  const hashBuf = await self.crypto.subtle.digest('SHA-256', arrayBuffer);
  const bytes = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function ensureModelLoaded() {
  if (model) return model;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const manifestUrl = new URL('./assets/manifest.json', import.meta.url);

    self.postMessage({ type: 'status', state: 'loading', progress: 0.05 });

    const manifestResp = await fetch(manifestUrl, { cache: 'no-cache' });
    if (!manifestResp.ok) {
      throw new Error(`Failed to fetch manifest.json (${manifestResp.status})`);
    }
    const manifest = await manifestResp.json();

    // Content-hash query string guarantees browser cache never pairs a new manifest with an old model.bin
    const ver = manifest.sha256 ? `?v=${manifest.sha256.slice(0, 8)}` : '';
    const binUrl = new URL(`./assets/model.bin${ver}`, import.meta.url);
    const binResp = await fetch(binUrl);
    if (!binResp.ok) {
      throw new Error(`Failed to fetch model.bin (${binResp.status})`);
    }

    let arrayBuffer;
    const totalBytes = Number(binResp.headers.get('content-length') || manifest.byte_len || 0);
    if (binResp.body && totalBytes > 0) {
      const reader = binResp.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        self.postMessage({
          type: 'status',
          state: 'loading',
          progress: Math.min(0.92, 0.05 + 0.87 * (received / totalBytes)),
        });
      }
      const merged = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      arrayBuffer = merged.buffer;
    } else {
      arrayBuffer = await binResp.arrayBuffer();
    }

    if (manifest.sha256) {
      const actualSha = await sha256Hex(arrayBuffer);
      if (actualSha && actualSha !== manifest.sha256) {
        throw new Error(`model.bin SHA-256 mismatch (expected ${manifest.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`);
      }
    }

    model = parseNbinBundle(arrayBuffer, manifest);
    self.postMessage({
      type: 'status',
      state: 'ready',
      progress: 1,
      vocabSize: manifest.vocab.length,
      byteLen: arrayBuffer.byteLength,
    });
    return model;
  })().catch((err) => {
    loadPromise = null;
    self.postMessage({ type: 'status', state: 'error', error: err?.message || String(err) });
    throw err;
  });

  return loadPromise;
}

self.addEventListener('message', async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'preload') {
    try {
      await ensureModelLoaded();
    } catch {
      // status error already posted
    }
    return;
  }

  if (msg.type === 'recognize') {
    const reqId = msg.reqId;
    try {
      const m = await ensureModelLoaded();
      const t0 = performance.now();
      const strokes = msg.strokes || [];
      if (strokes.length === 0) {
        self.postMessage({
          type: 'result',
          reqId,
          rawLatex: '',
          displayLatex: '',
          commitLatex: '',
          alternatives: [],
          latencyMs: 0,
          pointCount: 0,
          maxPoints: m.features?.max_points || 512,
        });
        return;
      }

      const orderedStrokes = orderStrokesSpatially(strokes);
      const { data: feats, length } = strokesToFeatures(orderedStrokes, m.features);
      const maxPoints = m.features?.max_points || 512;
      const { logits, tOut, vocabSize } = runInference(m, feats, length);
      const beamWidth = Math.max(1, Math.min(10, msg.beamWidth || 8));
      const beams = ctcPrefixBeamSearch(logits, tOut, vocabSize, beamWidth, m.blankId);

      // Re-rank beams with structural LaTeX syntax scoring so valid math (`X_{1}`)
      // beats broken CTC outputs (`\overline_{1}`), then deduplicate.
      const ranked = beams
        .map((b) => {
          const raw = decodeTokenIds(b.ids, m.vocab);
          const syntaxPenalty = scoreLatexSyntax(raw);
          return { raw, logProb: b.logProb, rankScore: b.logProb + syntaxPenalty };
        })
        .sort((a, b) => b.rankScore - a.rankScore);

      const seen = new Set();
      const alternatives = [];
      for (const item of ranked) {
        const display = sanitizeLiveLatex(item.raw, { showSlots: true, prettifyOps: true });
        const cleanCommit = sanitizeLiveLatex(item.raw, { showSlots: false, prettifyOps: true });
        if (!display || seen.has(display)) continue;
        seen.add(display);
        alternatives.push({ raw: item.raw, display, commit: cleanCommit || display, logProb: item.logProb });
        if (alternatives.length >= 6) break;
      }

      const top = alternatives[0] || { raw: '', display: '', commit: '' };
      const latencyMs = Math.round(performance.now() - t0);

      self.postMessage({
        type: 'result',
        reqId,
        rawLatex: top.raw,
        displayLatex: top.display,
        commitLatex: top.commit,
        alternatives,
        latencyMs,
        pointCount: length,
        maxPoints,
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        reqId,
        error: err?.message || String(err),
      });
    }
  }
});
