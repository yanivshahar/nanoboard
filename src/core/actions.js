import { cloneItem } from './state.js';
import { makeId, round2 } from './id.js';
import { translateStroke } from '../model/geometry.js';

/**
 * Reusable, testable board item mutations (create/update LaTeX, delete, duplicate, recolor, clear, import).
 * Keeps `main.js` focused strictly on app bootstrap and wiring.
 *
 * @param {{
 *   state: import('./state.js').BoardState,
 *   history: import('./history.js').HistoryManager,
 *   viewport: import('./viewport.js').Viewport,
 *   getClientId: () => string,
 *   getSelectedId: () => string | null,
 *   setSelectedId: (id: string | null) => void,
 * }} deps
 */
export function createBoardActions(deps) {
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
  };
}
