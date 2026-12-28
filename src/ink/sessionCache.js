/**
 * Ephemeral local LRU session cache for recently committed Math Ink nodes.
 *
 * Keeps raw strokes & top-K alternatives purely in local RAM (never written to
 * BoardState, localStorage, or E2EE MQTT sync packets) so users can:
 *   1. Continue an auto-committed equation seamlessly by drawing near it,
 *   2. Tap a fix chip right after auto-commit to swap LaTeX in-place,
 *   3. Tap Undo right after auto-commit to pop back into live ghost-ink strokes.
 */

export const REHYDRATE_POINT_BUDGET = 420;

/**
 * @typedef {Object} CachedInkEntry
 * @property {string} id
 * @property {Array<Array<[number, number]>>} strokes Deep-cloned raw strokes
 * @property {number} pointCount Last model resampled point count
 * @property {string} content Committed LaTeX string (used to detect external edits)
 * @property {string} displayLatex Display LaTeX string
 * @property {Array<{ raw: string, display: string, commit: string, logProb?: number }>} alternatives
 * @property {number} selectedIdx
 * @property {number} itemX Committed `LatexItem.x`
 * @property {number} itemY Committed `LatexItem.y`
 * @property {number} itemScale Committed `LatexItem.scale`
 * @property {{ minX: number, minY: number, maxX: number, maxY: number }} bounds Drawn ink bounds
 * @property {boolean} [isAppend] Whether this entry was committed via append mode (keep anchor/scale on fix-chip swap)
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
   * Store or refresh a committed Math Ink node in the LRU cache.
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
      alternatives: (entry.alternatives || []).map((a) => ({ ...a })),
      selectedIdx: typeof entry.selectedIdx === 'number' ? entry.selectedIdx : 0,
      itemX: entry.itemX,
      itemY: entry.itemY,
      itemScale: entry.itemScale || 1,
      bounds: { ...entry.bounds },
      isAppend: Boolean(entry.isAppend),
    };

    // Refresh LRU order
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
   * Update cached LaTeX + selected alternative after an in-place quick-fix chip swap.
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

  /**
   * Remove a node from the cache (e.g., deleted or edited via raw LaTeX / remote peer).
   * @param {string} id
   */
  invalidate(id) {
    this._entries.delete(id);
    if (this._lastCommittedId === id) {
      this._lastCommittedId = null;
    }
  }

  /** Clear all cached entries (e.g., on room switch). */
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

  /**
   * Whether a cached entry can safely be re-hydrated into raw strokes for BiGRU re-recognition
   * without exceeding the 512-point model budget.
   * @param {CachedInkEntry | null} entry
   * @param {import('../model/types.js').BoardItem | null | undefined} item
   * @param {number} [pointBudget=REHYDRATE_POINT_BUDGET]
   * @returns {boolean}
   */
  canRehydrate(entry, item, pointBudget = REHYDRATE_POINT_BUDGET) {
    return Boolean(
      this.isFreshForItem(entry, item) &&
        entry.strokes.length > 0 &&
        entry.pointCount <= pointBudget
    );
  }
}
