/**
 * Backward-compatible re-exports for the v1 `SubStrokeBiGRUCTC` kernel.
 *
 * Architecture-specific runtimes now live cleanly under `src/ink/runtimes/`
 * and are loaded lazily by `src/ink/runtimes/index.js` from `manifest.arch.type`.
 */

export { parseNbinBundle, runInference } from './runtimes/bigruCtc.js?v=1';
