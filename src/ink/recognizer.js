/**
 * Main-thread lazy client for the Math Ink Web Worker.
 *
 * Guarantees:
 * - **0 KB loaded at page startup:** Worker and `model.bin` are only created/fetched
 *   when `preload()` or `recognize()` is first invoked.
 * - **Latest-wins scheduling:** If the user draws rapidly while an inference call is
 *   running, intermediate snapshots are coalesced so mobile CPUs never queue stale work.
 */

export class MathInkRecognizer {
  /**
   * @param {{
   *   onStatus?: (info: { state: 'idle' | 'loading' | 'ready' | 'error', progress?: number, error?: string }) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this._onStatus = opts.onStatus || (() => {});
    /** @type {Worker | null} */
    this._worker = null;
    this.status = /** @type {'idle' | 'loading' | 'ready' | 'error'} */ ('idle');
    this.progress = 0;

    this._nextReqId = 1;
    this._inFlight = false;
    /** @type {{ strokes: Array<Array<[number, number]>>, beamWidth: number, resolve: Function, reject: Function } | null} */
    this._pending = null;
    /** @type {{ reqId: number, resolve: Function, reject: Function } | null} */
    this._active = null;
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const workerUrl = new URL('./worker.js', import.meta.url);
    const worker = new Worker(workerUrl, { type: 'module' });
    worker.addEventListener('message', (ev) => this._handleMessage(ev.data));
    worker.addEventListener('error', (err) => {
      const msg = err?.message || 'Math Ink worker error';
      this.status = 'error';
      this._onStatus({ state: 'error', error: msg });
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
    this.status = 'loading';
    this.progress = 0.02;
    this._onStatus({ state: 'loading', progress: this.progress });
    this._ensureWorker().postMessage({ type: 'preload' });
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
      this._pending = { strokes, beamWidth, resolve, reject };
      this._pump();
    });
  }

  _pump() {
    if (this._inFlight || !this._pending || !this._worker) return;
    const job = this._pending;
    this._pending = null;
    const reqId = this._nextReqId++;
    this._inFlight = true;
    this._active = { reqId, resolve: job.resolve, reject: job.reject };
    this._worker.postMessage({
      type: 'recognize',
      reqId,
      strokes: job.strokes,
      beamWidth: job.beamWidth,
    });
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'status') {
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
        active.resolve(msg);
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
