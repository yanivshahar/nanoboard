/**
 * Main-thread lazy client for the Math Ink Web Worker.
 *
 * Guarantees:
 * - **0 KB loaded at page startup:** Worker and `model.bin` are only created/fetched
 *   when `preload()` or `recognize()` is first invoked.
 * - **Lazy model switching:** Calling `setModel(id)` while idle updates the chosen
 *   model ID without spawning the Worker or downloading any bytes until Math Ink is used.
 * - **Latest-wins scheduling:** If the user draws rapidly while an inference call is
 *   running, intermediate snapshots are coalesced so mobile CPUs never queue stale work.
 */

import { getInkModel, resolveInkModelId } from './models.js?v=1';

export class MathInkRecognizer {
  /**
   * @param {{
   *   modelId?: string,
   *   onStatus?: (info: {
   *     state: 'idle' | 'loading' | 'ready' | 'error',
   *     progress?: number,
   *     error?: string,
   *     modelId?: string,
   *     modelName?: string,
   *     shortLabel?: string,
   *     cached?: boolean,
   *   }) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this._onStatus = opts.onStatus || (() => {});
    this._modelId = resolveInkModelId(opts.modelId);
    /** @type {Worker | null} */
    this._worker = null;
    this.status = /** @type {'idle' | 'loading' | 'ready' | 'error'} */ ('idle');
    this.progress = 0;

    this._nextReqId = 1;
    this._generation = 0;
    this._inFlight = false;
    /** @type {{ strokes: Array<Array<[number, number]>>, beamWidth: number, generation: number, resolve: Function, reject: Function } | null} */
    this._pending = null;
    /** @type {{ reqId: number, generation: number, resolve: Function, reject: Function } | null} */
    this._active = null;
  }

  /** @returns {string} */
  getModelId() {
    return this._modelId;
  }

  /**
   * Switch the selected Math Ink model lazily.
   * When `preload` is false and the Worker has not been started yet, this performs
   * **0 network requests and spawns 0 Workers**.
   *
   * @param {string} modelId
   * @param {{ preload?: boolean }} [opts]
   * @returns {boolean} Whether the selected model ID changed
   */
  setModel(modelId, { preload = false } = {}) {
    const nextId = resolveInkModelId(modelId);
    if (nextId === this._modelId) {
      if (preload && this.status === 'idle') {
        this.preload();
      }
      return false;
    }

    this._modelId = nextId;
    this.cancel();
    const entry = getInkModel(nextId);

    if (!this._worker) {
      this.status = 'idle';
      this.progress = 0;
      if (preload) {
        this.preload();
      } else {
        this._onStatus({
          state: 'idle',
          progress: 0,
          modelId: nextId,
          modelName: entry.name,
          shortLabel: entry.shortLabel,
        });
      }
      return true;
    }

    this.status = preload ? 'loading' : 'idle';
    this.progress = preload ? 0.02 : 0;
    this._onStatus({
      state: this.status,
      progress: this.progress,
      modelId: nextId,
      modelName: entry.name,
      shortLabel: entry.shortLabel,
    });
    this._worker.postMessage({ type: 'setModel', modelId: nextId, preload });
    return true;
  }

  /**
   * Invalidate any queued or in-flight recognition so stale Worker replies can never
   * overwrite a Clear, Undo, model switch, or user-selected alternative pill.
   */
  cancel() {
    this._generation++;
    if (this._pending) {
      const p = this._pending;
      this._pending = null;
      p.resolve({
        rawLatex: '',
        displayLatex: '',
        commitLatex: '',
        alternatives: [],
        latencyMs: 0,
        stale: true,
      });
    }
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const workerUrl = new URL('./worker.js?v=28', import.meta.url);
    const worker = new Worker(workerUrl, { type: 'module' });
    worker.addEventListener('message', (ev) => this._handleMessage(ev.data));
    worker.addEventListener('error', (err) => {
      const msg = err?.message || 'Math Ink worker error';
      this.status = 'error';
      this._onStatus({ state: 'error', error: msg, modelId: this._modelId });
      if (this._active) {
        this._active.reject(new Error(msg));
        this._active = null;
      }
      this._inFlight = false;
      this._pump();
    });
    this._worker = worker;
    return worker;
  }

  preload() {
    if (this.status === 'ready' || this.status === 'loading') return;
    const entry = getInkModel(this._modelId);
    this.status = 'loading';
    this.progress = 0.02;
    this._onStatus({
      state: 'loading',
      progress: this.progress,
      modelId: this._modelId,
      modelName: entry.name,
      shortLabel: entry.shortLabel,
    });
    this._ensureWorker().postMessage({ type: 'preload', modelId: this._modelId });
  }

  /**
   * Recognize raw strokes in the Worker (coalescing rapid calls to latest-wins).
   * @param {Array<Array<[number, number]>>} strokes
   * @param {number} [beamWidth=5]
   * @returns {Promise<{
   *   rawLatex: string,
   *   displayLatex: string,
   *   commitLatex: string,
   *   alternatives: Array<{ raw: string, display: string, commit: string, logProb: number }>,
   *   latencyMs: number,
   *   stale?: boolean,
   * }>}
   */
  recognize(strokes, beamWidth = 5) {
    this._ensureWorker();
    const generation = this._generation;
    return new Promise((resolve, reject) => {
      if (this._pending) {
        this._pending.resolve({
          rawLatex: '',
          displayLatex: '',
          commitLatex: '',
          alternatives: [],
          latencyMs: 0,
          stale: true,
        });
      }
      this._pending = { strokes, beamWidth, generation, resolve, reject };
      this._pump();
    });
  }

  _pump() {
    if (this._inFlight || !this._pending || !this._worker) return;
    const job = this._pending;
    this._pending = null;
    const reqId = this._nextReqId++;
    this._inFlight = true;
    this._active = { reqId, generation: job.generation, resolve: job.resolve, reject: job.reject };
    this._worker.postMessage({
      type: 'recognize',
      reqId,
      modelId: this._modelId,
      strokes: job.strokes,
      beamWidth: job.beamWidth,
    });
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'status') {
      if (msg.modelId && msg.modelId !== this._modelId) return;
      this.status = msg.state;
      this.progress = msg.progress ?? this.progress;
      this._onStatus(msg);
      return;
    }

    if (msg.type === 'result') {
      if (this._active && this._active.reqId === msg.reqId) {
        const active = this._active;
        this._active = null;
        this._inFlight = false;
        if (active.generation !== this._generation) {
          active.resolve({ ...msg, stale: true });
        } else {
          active.resolve(msg);
        }
      } else {
        this._inFlight = false;
      }
      this._pump();
      return;
    }

    if (msg.type === 'error') {
      if (this._active && this._active.reqId === msg.reqId) {
        const active = this._active;
        this._active = null;
        this._inFlight = false;
        active.reject(new Error(msg.error || 'Recognition failed'));
      } else {
        this._inFlight = false;
      }
      this._pump();
    }
  }

  destroy() {
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
    this._active = null;
    this._pending = null;
    this._inFlight = false;
  }
}
