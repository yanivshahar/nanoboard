/**
 * Lazy runtime dispatcher keyed by `manifest.arch.type`.
 *
 * Uses dynamic `import()` so adding future model runtimes adds **0 KB** unless
 * a model of that architecture is actually loaded by the user.
 */

/** @type {Record<string, () => Promise<any>>} */
const RUNTIME_LOADERS = {
  SubStrokeBiGRUCTC: () => import('./bigruCtc.js?v=1'),
};

export const SUPPORTED_ARCH_TYPES = Object.freeze(Object.keys(RUNTIME_LOADERS));

/** @type {Map<string, any>} */
const runtimeCache = new Map();

/**
 * Lazily load and cache the runtime adapter for a manifest's `arch.type`.
 * @param {string} archType
 * @returns {Promise<{
 *   ARCH_TYPE: string,
 *   parseModel: (buffer: ArrayBuffer, manifest: any) => any,
 *   recognize: (model: any, strokes: Array<Array<[number, number]>>, opts?: { beamWidth?: number }) => {
 *     ranked: Array<{ raw: string, logProb: number, rankScore: number }>,
 *     pointCount: number,
 *     maxPoints: number,
 *   },
 * }>}
 */
export async function loadRuntimeForArch(archType) {
  if (runtimeCache.has(archType)) {
    return runtimeCache.get(archType);
  }
  const loader = RUNTIME_LOADERS[archType];
  if (!loader) {
    throw new Error(
      `Unsupported Math Ink model architecture "${archType}". Supported: ${SUPPORTED_ARCH_TYPES.join(', ')}`
    );
  }
  const mod = await loader();
  runtimeCache.set(archType, mod);
  return mod;
}
