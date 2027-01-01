/**
 * Pure, zero-weight catalog of local Math Ink recognition models.
 *
 * Naming follows a clean `Technology · Size` scheme (e.g. `Stroke BiGRU · Small`,
 * scaling to future `Ink Transformer · Small` / `Medium`) so users can tell model
 * families and sizes apart without cluttering the UI with training internals.
 *
 * Keeping this metadata separate from `worker.js` and `runtimes/` guarantees
 * Settings UI can render available models and persist the user's choice with
 * **0 KB** of model weights or inference kernels loaded at page startup.
 */

export const INK_MODEL_CACHE_NAME = 'nanoboard-ink-models-v1';

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   shortLabel: string,
 *   techLabel: string,
 *   sizeTier: string,
 *   archType: string,
 *   sizeBytes: number,
 *   speedLabel: string,
 *   summary: string,
 *   manifestPath: string,
 *   weightsPath: string,
 *   default?: boolean,
 * }} InkModelEntry
 */

/** @type {readonly InkModelEntry[]} */
export const INK_MODELS = Object.freeze([
  Object.freeze({
    id: 'stroke-bigru-small',
    name: 'Stroke BiGRU · Small',
    shortLabel: 'BiGRU Small',
    techLabel: 'Stroke BiGRU',
    sizeTier: 'Small',
    archType: 'SubStrokeBiGRUCTC',
    sizeBytes: 3018648,
    speedLabel: 'Fast',
    summary: 'Stroke-sequence model — compact, fast on phones, and runs 100% offline.',
    manifestPath: './assets/manifest.json',
    weightsPath: './assets/model.bin',
    default: true,
  }),
]);

export const DEFAULT_INK_MODEL_ID =
  INK_MODELS.find((m) => m.default)?.id || INK_MODELS[0].id;

/**
 * Return the catalog entry for `id`, falling back to the default model.
 * @param {string | null | undefined} id
 * @returns {InkModelEntry}
 */
export function getInkModel(id) {
  if (typeof id === 'string') {
    const match = INK_MODELS.find((m) => m.id === id);
    if (match) return match;
  }
  return INK_MODELS.find((m) => m.id === DEFAULT_INK_MODEL_ID) || INK_MODELS[0];
}

/**
 * Normalize an arbitrary persisted ID into a valid registered model ID.
 * @param {string | null | undefined} id
 * @returns {string}
 */
export function resolveInkModelId(id) {
  return getInkModel(id).id;
}

/**
 * Format a model weight byte size for compact UI badges (e.g. `2.9 MB`).
 * @param {number} bytes
 * @returns {string}
 */
export function formatModelSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
