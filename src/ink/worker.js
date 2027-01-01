/**
 * Dedicated ES Module Web Worker for zero-UI-jank local strokes-to-LaTeX recognition.
 *
 * Architecture-agnostic & strictly lazy:
 * - Resolves the selected model from `models.js`.
 * - Fetches only that model's `manifest.json` + `model.bin` (cached in Cache API by SHA-256).
 * - Dynamically imports only the matching inference runtime via `runtimes/index.js`.
 */

import {
  DEFAULT_INK_MODEL_ID,
  INK_MODEL_CACHE_NAME,
  getInkModel,
  resolveInkModelId,
} from './models.js?v=1';
import { loadRuntimeForArch } from './runtimes/index.js?v=1';
import { sanitizeLiveLatex } from './mathAst.js?v=27';

let activeModelId = DEFAULT_INK_MODEL_ID;
/** @type {string | null} */
let loadedModelId = null;
/** @type {any} */
let loadedModel = null;
/** @type {any} */
let loadedRuntime = null;
/** @type {string | null} */
let loadingModelId = null;
/** @type {Promise<{ model: any, runtime: any, modelId: string }> | null} */
let loadPromise = null;
let loadEpoch = 0;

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

async function openModelCache() {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(INK_MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

/**
 * Fetch model weights with optional Cache API persistence and streaming progress.
 * @param {URL} binUrl
 * @param {any} manifest
 * @param {(progress: number) => void} onProgress
 * @returns {Promise<{ buffer: ArrayBuffer, cached: boolean }>}
 */
async function fetchWeightsWithCache(binUrl, manifest, onProgress) {
  const cache = await openModelCache();
  const cacheKey = binUrl.href;

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit && hit.ok) {
        const cachedBuf = await hit.arrayBuffer();
        if (!manifest.sha256) {
          return { buffer: cachedBuf, cached: true };
        }
        const actualSha = await sha256Hex(cachedBuf);
        if (!actualSha || actualSha === manifest.sha256) {
          return { buffer: cachedBuf, cached: true };
        }
        await cache.delete(cacheKey).catch(() => {});
      }
    } catch {
      // Ignore cache read failures and fall back to network fetch.
    }
  }

  const binResp = await fetch(binUrl);
  if (!binResp.ok) {
    throw new Error(`Failed to fetch model weights (${binResp.status})`);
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
      onProgress(Math.min(0.92, 0.08 + 0.84 * (received / totalBytes)));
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
      throw new Error(
        `model.bin SHA-256 mismatch (expected ${manifest.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`
      );
    }
  }

  if (cache) {
    try {
      await cache.put(
        cacheKey,
        new Response(arrayBuffer.slice(0), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      );
    } catch {
      // Ignore quota / private-mode cache write errors.
    }
  }

  return { buffer: arrayBuffer, cached: false };
}

function unloadCurrentModel() {
  loadEpoch++;
  loadedModel = null;
  loadedRuntime = null;
  loadedModelId = null;
  loadingModelId = null;
  loadPromise = null;
}

/**
 * Lazily load the requested model + its architecture-specific runtime.
 * @param {string | null | undefined} requestedModelId
 */
async function ensureModelLoaded(requestedModelId) {
  const targetId = resolveInkModelId(requestedModelId || activeModelId);
  activeModelId = targetId;

  if (loadedModel && loadedRuntime && loadedModelId === targetId) {
    return { model: loadedModel, runtime: loadedRuntime, modelId: targetId };
  }
  if (loadPromise && loadingModelId === targetId) {
    return loadPromise;
  }

  unloadCurrentModel();
  const myEpoch = loadEpoch;
  loadingModelId = targetId;
  const entry = getInkModel(targetId);

  const pending = (async () => {
    const manifestUrl = new URL(entry.manifestPath, import.meta.url);
    self.postMessage({
      type: 'status',
      state: 'loading',
      progress: 0.05,
      modelId: targetId,
      modelName: entry.name,
      shortLabel: entry.shortLabel,
    });

    const manifestResp = await fetch(manifestUrl, { cache: 'no-cache' });
    if (!manifestResp.ok) {
      throw new Error(`Failed to fetch manifest.json for ${entry.name} (${manifestResp.status})`);
    }
    const manifest = await manifestResp.json();
    const archType = manifest.arch?.type || entry.archType;

    // Load only the matching inference runtime module (0 KB for unused architectures).
    const runtime = await loadRuntimeForArch(archType);

    // Content-hash query string guarantees browser cache never pairs a new manifest with old weights.
    const ver = manifest.sha256 ? `?v=${manifest.sha256.slice(0, 8)}` : '';
    const binUrl = new URL(`${entry.weightsPath}${ver}`, import.meta.url);
    const { buffer, cached } = await fetchWeightsWithCache(binUrl, manifest, (progress) => {
      if (myEpoch !== loadEpoch) return;
      self.postMessage({
        type: 'status',
        state: 'loading',
        progress,
        modelId: targetId,
        modelName: entry.name,
        shortLabel: entry.shortLabel,
      });
    });

    const parsedModel = runtime.parseModel(buffer, manifest);

    if (myEpoch !== loadEpoch) {
      // Another `setModel` superseded this load while weights were downloading.
      return ensureModelLoaded(activeModelId);
    }

    loadedModel = parsedModel;
    loadedRuntime = runtime;
    loadedModelId = targetId;
    loadingModelId = null;
    loadPromise = null;

    self.postMessage({
      type: 'status',
      state: 'ready',
      progress: 1,
      modelId: targetId,
      modelName: entry.name,
      shortLabel: entry.shortLabel,
      archType,
      vocabSize: manifest.vocab?.length || 0,
      byteLen: buffer.byteLength,
      cached,
    });
    return { model: loadedModel, runtime: loadedRuntime, modelId: targetId };
  })().catch((err) => {
    if (myEpoch === loadEpoch) {
      loadPromise = null;
      loadingModelId = null;
      self.postMessage({
        type: 'status',
        state: 'error',
        modelId: targetId,
        modelName: entry.name,
        shortLabel: entry.shortLabel,
        error: err?.message || String(err),
      });
    }
    throw err;
  });

  loadPromise = pending;
  return pending;
}

self.addEventListener('message', async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'setModel') {
    const nextId = resolveInkModelId(msg.modelId);
    const entry = getInkModel(nextId);
    if (nextId !== loadedModelId && nextId !== loadingModelId) {
      unloadCurrentModel();
      activeModelId = nextId;
    } else {
      activeModelId = nextId;
    }

    if (msg.preload) {
      try {
        await ensureModelLoaded(nextId);
      } catch {
        // Status error already posted.
      }
    } else {
      const alreadyReady = Boolean(loadedModel && loadedModelId === nextId);
      self.postMessage({
        type: 'status',
        state: alreadyReady ? 'ready' : 'idle',
        progress: alreadyReady ? 1 : 0,
        modelId: nextId,
        modelName: entry.name,
        shortLabel: entry.shortLabel,
      });
    }
    return;
  }

  if (msg.type === 'preload') {
    try {
      await ensureModelLoaded(msg.modelId);
    } catch {
      // Status error already posted.
    }
    return;
  }

  if (msg.type === 'clearCache') {
    let ok = false;
    if (typeof caches !== 'undefined') {
      try {
        ok = await caches.delete(INK_MODEL_CACHE_NAME);
      } catch {
        ok = false;
      }
    }
    self.postMessage({ type: 'cacheCleared', reqId: msg.reqId, ok });
    return;
  }

  if (msg.type === 'recognize') {
    const reqId = msg.reqId;
    try {
      const { model, runtime, modelId } = await ensureModelLoaded(msg.modelId);
      const t0 = performance.now();
      const strokes = msg.strokes || [];
      if (strokes.length === 0) {
        self.postMessage({
          type: 'result',
          reqId,
          modelId,
          rawLatex: '',
          displayLatex: '',
          commitLatex: '',
          alternatives: [],
          latencyMs: 0,
          pointCount: 0,
          maxPoints: model.features?.max_points || 512,
        });
        return;
      }

      const { ranked, pointCount, maxPoints } = runtime.recognize(model, strokes, {
        beamWidth: msg.beamWidth || 8,
      });

      const seen = new Set();
      const alternatives = [];
      for (const item of ranked) {
        const display = sanitizeLiveLatex(item.raw, { showSlots: true, prettifyOps: true });
        const cleanCommit = sanitizeLiveLatex(item.raw, { showSlots: false, prettifyOps: true });
        if (!display || seen.has(display)) continue;
        seen.add(display);
        alternatives.push({
          raw: item.raw,
          display,
          commit: cleanCommit || display,
          logProb: item.logProb,
        });
        if (alternatives.length >= 6) break;
      }

      const top = alternatives[0] || { raw: '', display: '', commit: '' };
      const latencyMs = Math.round(performance.now() - t0);

      self.postMessage({
        type: 'result',
        reqId,
        modelId,
        rawLatex: top.raw,
        displayLatex: top.display,
        commitLatex: top.commit,
        alternatives,
        latencyMs,
        pointCount,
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
