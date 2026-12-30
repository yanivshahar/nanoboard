import { cloneItem } from './state.js?v=17';
import { makeId, round2 } from './id.js';
import { getStrokeBounds, translateStroke } from '../model/geometry.js';
import {
  MAX_PAGES,
  MIN_PAGES,
  getItemPageIndices,
  getNearestPageIndex,
  getPageRect,
  getPageSpec,
  isNotebookLayout,
  normalizeLayout,
  normalizeOrientation,
  normalizePattern,
} from '../model/notebook.js?v=17';

/**
 * Reusable, testable board item & notebook document mutations
 * (create/update LaTeX, delete, duplicate, recolor, clear, import, layout/pattern/pages).
 * Keeps `main.js` focused strictly on app bootstrap and wiring.
 *
 * @param {{
 *   state: import('./state.js').BoardState,
 *   history: import('./history.js').HistoryManager,
 *   viewport: import('./viewport.js').Viewport,
 *   getClientId: () => string,
 *   getSelectedId: () => string | null,
 *   setSelectedId: (id: string | null) => void,
 *   getLatexBounds?: (id: string) => { minX: number, minY: number, maxX: number, maxY: number } | null,
 * }} deps
 */
export function createBoardActions(deps) {
  /**
   * @param {import('../model/types.js').BoardItem} item
   * @returns {{ minX: number, minY: number, maxX: number, maxY: number } | null}
   */
  function getItemBounds(item) {
    if (!item || item.deleted) return null;
    if (item.type === 'stroke') return getStrokeBounds(item);
    if (item.type === 'latex') {
      const live = deps.getLatexBounds?.(item.id);
      if (live) return live;
      const scale = item.scale || 1;
      const estW = (item.mode === 'mixed' ? item.width || 240 : Math.max(48, item.content.length * 12)) * scale;
      const estH = 36 * scale;
      return { minX: item.x, minY: item.y, maxX: item.x + estW, maxY: item.y + estH };
    }
    return null;
  }

  return {
    /**
     * Create or update a LaTeX node from the floating editor or Math Ink.
     * @param {{ id: string | null, wx?: number, wy?: number, content: string, mode: import('../model/types.js').LatexMode, color: import('../model/types.js').PaletteKey, scale?: number }} payload
     */
    commitLatex({ id, wx, wy, content, mode, color, scale }) {
      if (id) {
        const prev = deps.state.get(id);
        if (!prev || prev.deleted) return null;
        const before = cloneItem(prev);
        const next = { ...prev, content, mode, color, deleted: false };
        if (Number.isFinite(wx)) next.x = round2(wx);
        if (Number.isFinite(wy)) next.y = round2(wy);
        if (Number.isFinite(scale) && scale > 0) next.scale = round2(scale);
        const after = deps.state.upsertLocal(next, deps.getClientId());
        deps.history.push([before], [after]);
        return after;
      }
      const created = deps.state.upsertLocal(
        {
          id: makeId('tex'),
          type: 'latex',
          x: round2(wx ?? 0),
          y: round2(wy ?? 0),
          content,
          mode,
          color,
          scale: Number.isFinite(scale) && scale > 0 ? round2(scale) : 1,
          deleted: false,
        },
        deps.getClientId()
      );
      deps.history.push([null], [created]);
      return created;
    },

    /** @param {string} id */
    deleteItem(id) {
      const prev = deps.state.get(id);
      if (!prev || prev.deleted) return false;
      const before = cloneItem(prev);
      const deleted = deps.state.deleteLocal(id, deps.getClientId());
      if (deleted) {
        deps.history.push([before], [deleted]);
      }
      if (deps.getSelectedId() === id) {
        deps.setSelectedId(null);
      }
      return true;
    },

    deleteSelected() {
      const id = deps.getSelectedId();
      return id ? this.deleteItem(id) : false;
    },

    duplicateSelected() {
      const id = deps.getSelectedId();
      if (!id) return null;
      const src = deps.state.get(id);
      if (!src || src.deleted) return null;
      const offset = 24 / deps.viewport.scale;
      let dup;
      if (src.type === 'latex') {
        dup = {
          ...cloneItem(src),
          id: makeId('tex'),
          x: round2(src.x + offset),
          y: round2(src.y + offset),
        };
      } else {
        dup = {
          ...cloneItem(src),
          id: makeId('s'),
          points: translateStroke(src, offset, offset),
        };
      }
      const saved = deps.state.upsertLocal(dup, deps.getClientId());
      deps.history.push([null], [saved]);
      deps.setSelectedId(saved.id);
      return saved;
    },

    /** @param {import('../model/types.js').PaletteKey} color */
    recolorSelected(color) {
      const id = deps.getSelectedId();
      if (!id) return null;
      const prev = deps.state.get(id);
      if (!prev || prev.deleted || prev.color === color) return null;
      const before = cloneItem(prev);
      const after = deps.state.upsertLocal({ ...prev, color }, deps.getClientId());
      deps.history.push([before], [after]);
      return after;
    },

    clearBoard() {
      const { before, after } = deps.state.clearLocal(deps.getClientId());
      if (after.length > 0) {
        deps.history.push(before, after);
        deps.setSelectedId(null);
      }
      return after.length;
    },

    /** @param {import('../model/types.js').BoardItem[]} items */
    importItems(items) {
      if (!items || items.length === 0) return [];
      const before = items.map((i) => {
        const ex = deps.state.get(i.id);
        return ex ? cloneItem(ex) : null;
      });
      const saved = deps.state.upsertManyLocal(items, deps.getClientId());
      deps.history.push(before, saved);
      return saved;
    },

    /**
     * Switch board layout ('infinite' | 'a4' | 'a5') non-destructively.
     * @param {import('../model/types.js').BoardLayout} layout
     */
    setLayout(layout) {
      const normalized = normalizeLayout(layout);
      const cur = deps.state.getConfig();
      if (cur.layout === normalized && deps.state.hasExplicitConfig()) return cur;
      return deps.state.updateConfigLocal({ layout: normalized }, deps.getClientId());
    },

    /**
     * Switch notebook page orientation ('portrait' | 'landscape') non-destructively.
     * @param {import('../model/types.js').PageOrientation} orientation
     */
    setOrientation(orientation) {
      const normalized = normalizeOrientation(orientation);
      const cur = deps.state.getConfig();
      if (cur.orientation === normalized && deps.state.hasExplicitConfig()) return cur;
      return deps.state.updateConfigLocal({ orientation: normalized }, deps.getClientId());
    },

    /**
     * Set room paper pattern ('blank' | 'dotted' | 'lines').
     * @param {import('../model/types.js').PaperPattern} pattern
     */
    setPattern(pattern) {
      const normalized = normalizePattern(pattern);
      const cur = deps.state.getConfig();
      if (cur.pattern === normalized && deps.state.hasExplicitConfig()) return cur;
      return deps.state.updateConfigLocal({ pattern: normalized }, deps.getClientId());
    },

    /**
     * Append a new page in notebook mode (up to MAX_PAGES).
     * @returns {{ config: import('../model/types.js').BoardConfig, addedIndex: number } | null}
     */
    addPage() {
      const cur = deps.state.getConfig();
      if (!isNotebookLayout(cur.layout)) return null;
      if (cur.pageCount >= MAX_PAGES) return null;
      const nextCount = cur.pageCount + 1;
      const config = deps.state.updateConfigLocal({ pageCount: nextCount }, deps.getClientId());
      return { config, addedIndex: nextCount - 1 };
    },

    /**
     * Count active items strictly on the last notebook page (matching removeLastPage clear predicate).
     * @returns {number}
     */
    getLastPageItemCount() {
      const cur = deps.state.getConfig();
      if (!isNotebookLayout(cur.layout) || cur.pageCount <= MIN_PAGES) return 0;
      const lastIdx = cur.pageCount - 1;
      let count = 0;
      for (const item of deps.state.getAllActive()) {
        const b = getItemBounds(item);
        if (!b) continue;
        const pages = getItemPageIndices(cur.layout, cur.pageCount, b, cur.orientation);
        if (pages.length === 1 && pages[0] === lastIdx) count++;
      }
      return count;
    },

    /**
     * Remove the last notebook page (never drops below 1 page).
     * Optionally soft-deletes items strictly belonging to that page with full Undo support.
     * @param {{ clearItems?: boolean }} [opts]
     */
    removeLastPage(opts = {}) {
      const cur = deps.state.getConfig();
      if (!isNotebookLayout(cur.layout) || cur.pageCount <= MIN_PAGES) return null;
      const lastIdx = cur.pageCount - 1;

      if (opts.clearItems) {
        const toDelete = [];
        for (const item of deps.state.getAllActive()) {
          const b = getItemBounds(item);
          if (!b) continue;
          const pages = getItemPageIndices(cur.layout, cur.pageCount, b, cur.orientation);
          if (pages.length === 1 && pages[0] === lastIdx) {
            toDelete.push(item);
          }
        }
        if (toDelete.length > 0) {
          const before = toDelete.map(cloneItem);
          const after = toDelete.map((item) => ({ ...cloneItem(item), deleted: true }));
          const saved = deps.state.upsertManyLocal(after, deps.getClientId());
          deps.history.push(before, saved.map(cloneItem));
          if (toDelete.some((item) => item.id === deps.getSelectedId())) {
            deps.setSelectedId(null);
          }
        }
      }

      return deps.state.updateConfigLocal({ pageCount: cur.pageCount - 1 }, deps.getClientId());
    },

    /**
     * Frame a specific notebook page cleanly in the viewport (top-aligned / centered).
     * @param {number} pageIndex
     * @param {{ preserveScale?: boolean }} [opts]
     */
    focusPage(pageIndex, opts = {}) {
      const cur = deps.state.getConfig();
      if (!isNotebookLayout(cur.layout)) return;
      const clamped = Math.max(0, Math.min(cur.pageCount - 1, pageIndex));
      const rect = getPageRect(cur.layout, clamped, cur.orientation);
      if (rect) {
        deps.viewport.fitRect(rect, opts);
      }
    },

    /**
     * Switch to another notebook page while preserving the exact relative spot (localX, localY)
     * and zoom level on screen. Falls back to `focusPage` if the camera was far off-page.
     * @param {number} pageIndex
     */
    jumpToPage(pageIndex) {
      const cur = deps.state.getConfig();
      if (!isNotebookLayout(cur.layout)) return;
      const spec = getPageSpec(cur.layout, cur.orientation);
      if (!spec) return;

      const targetIdx = Math.max(0, Math.min(cur.pageCount - 1, pageIndex));
      const vp = deps.viewport;
      const centerWorld = vp.screenToWorld(vp.stageWidth * 0.5, vp.stageHeight * 0.45);
      const fromIdx = getNearestPageIndex(cur.layout, cur.pageCount, centerWorld.y, cur.orientation);
      if (fromIdx === targetIdx) return;

      const fromRect = getPageRect(cur.layout, fromIdx, cur.orientation);
      const toRect = getPageRect(cur.layout, targetIdx, cur.orientation);
      if (!fromRect || !toRect) return;

      const onCurrentPageRegion =
        centerWorld.x >= fromRect.x - fromRect.width * 0.5 &&
        centerWorld.x <= fromRect.right + fromRect.width * 0.5 &&
        centerWorld.y >= fromRect.y - spec.gapPx &&
        centerWorld.y <= fromRect.bottom + spec.gapPx;

      if (!onCurrentPageRegion) {
        vp.fitRect(toRect, { preserveScale: true });
        return;
      }

      const deltaWorldY = toRect.y - fromRect.y;
      vp.panBy(0, -deltaWorldY * vp.scale);
    },
  };
}
