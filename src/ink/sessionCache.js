/**
 * Ephemeral local LRU session cache for the most recently committed Math Ink chunk per node.
 *
 * Keeps raw strokes & chunk-scoped top-K alternatives purely in local RAM (never written to
 * BoardState, localStorage, or E2EE MQTT sync packets) so users can:
 *   1. Tap a chunk-scoped fix chip right after commit/append to swap ONLY that chunk in-place,
 *   2. Tap Undo (`↩` / `Ctrl+Z`) right after commit/append to pop ONLY that last chunk back into
 *      live ghost-ink strokes (keeping any earlier committed prefix/suffix locked!).
 */

/**
 * @typedef {Object} CachedInkEntry
 * @property {string} id Committed `LatexItem.id`
 * @property {Array<Array<[number, number]>>} strokes Deep-cloned raw strokes for the last chunk only
 * @property {number} pointCount Last model resampled point count
 * @property {string} content Full committed LaTeX string (used to detect external edits)
 * @property {string} displayLatex Full display LaTeX string
 * @property {string} splicePrefix Locked LaTeX prefix before the last chunk ('' for standalone)
 * @property {string} spliceSuffix Locked LaTeX suffix after the last chunk ('' for standalone/append)
 * @property {Array<{ raw: string, chipDisplay?: string, display: string, commit: string, logProb?: number }>} alternatives
 * @property {number} selectedIdx
 * @property {number} itemX Committed `LatexItem.x`
 * @property {number} itemY Committed `LatexItem.y`
 * @property {number} itemScale Committed `LatexItem.scale`
 * @property {{ minX: number, minY: number, maxX: number, maxY: number }} bounds Drawn ink bounds for the chunk
 * @property {boolean} isSplice Whether this commit updated an existing equation via append/replace/insert
 */

export class InkSessionCache {
  /** @param {number} [maxEntries=20] */
  constructor(maxEntries = 20) {
    this.maxEntries = maxEntries;
    /** @type {Map<string, CachedInkEntry>} */
    this._entries = new Map();
    /** @type {string | null} */
    this._lastCommittedId = null;
  }

  /**
   * Store or refresh the latest committed chunk for a Math Ink node.
   * @param {CachedInkEntry} entry
   */
  remember(entry) {
    if (!entry || !entry.id) return;
    const cloned = {
      id: entry.id,
      strokes: (entry.strokes || []).map((pts) => pts.map(([x, y]) => [x, y])),
      pointCount: entry.pointCount || 0,
      content: entry.content || '',
      displayLatex: entry.displayLatex || entry.content || '',
      splicePrefix: entry.splicePrefix || '',
      spliceSuffix: entry.spliceSuffix || '',
      alternatives: (entry.alternatives || []).map((a) => ({ ...a })),
      selectedIdx: typeof entry.selectedIdx === 'number' ? entry.selectedIdx : 0,
      itemX: entry.itemX,
      itemY: entry.itemY,
      itemScale: entry.itemScale || 1,
      bounds: { ...entry.bounds },
      isSplice: Boolean(entry.isSplice),
    };

    this._entries.delete(cloned.id);
    this._entries.set(cloned.id, cloned);
    this._lastCommittedId = cloned.id;

    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._entries.delete(oldestKey);
      if (this._lastCommittedId === oldestKey) {
        this._lastCommittedId = null;
      }
    }
  }

  /**
   * @param {string | null | undefined} id
   * @returns {CachedInkEntry | null}
   */
  get(id) {
    if (!id) return null;
    return this._entries.get(id) || null;
  }

  /** @returns {CachedInkEntry | null} */
  getLastCommitted() {
    return this._lastCommittedId ? this._entries.get(this._lastCommittedId) || null : null;
  }

  /** @param {string | null} id */
  setLastCommittedId(id) {
    this._lastCommittedId = id && this._entries.has(id) ? id : null;
  }

  /**
   * Update cached full LaTeX + selected alternative after an in-place quick-fix chip swap.
   * @param {string} id
   * @param {{ content: string, displayLatex: string, selectedIdx: number, itemX?: number, itemY?: number, itemScale?: number }} patch
   */
  updateAfterSwap(id, patch) {
    const entry = this._entries.get(id);
    if (!entry) return;
    entry.content = patch.content;
    entry.displayLatex = patch.displayLatex;
    entry.selectedIdx = patch.selectedIdx;
    if (typeof patch.itemX === 'number') entry.itemX = patch.itemX;
    if (typeof patch.itemY === 'number') entry.itemY = patch.itemY;
    if (typeof patch.itemScale === 'number') entry.itemScale = patch.itemScale;
  }

  /** @param {string} id */
  invalidate(id) {
    this._entries.delete(id);
    if (this._lastCommittedId === id) {
      this._lastCommittedId = null;
    }
  }

  clear() {
    this._entries.clear();
    this._lastCommittedId = null;
  }

  /**
   * Check whether a cached entry still matches the live BoardState item (unedited, not deleted).
   * @param {CachedInkEntry | null} entry
   * @param {import('../model/types.js').BoardItem | null | undefined} item
   * @returns {boolean}
   */
  isFreshForItem(entry, item) {
    return Boolean(
      entry &&
        item &&
        !item.deleted &&
        item.type === 'latex' &&
        item.content === entry.content
    );
  }
}
