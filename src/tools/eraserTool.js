import { hitTestStroke } from '../model/geometry.js';
import { cloneItem } from '../core/state.js?v=15';

/**
 * Stroke- and LaTeX-node-level eraser tool.
 * Groups all items erased in a single swipe into one Undo entry.
 *
 * @param {{
 *   state: import('../core/state.js').BoardState,
 *   history: import('../core/history.js').HistoryManager,
 *   latexOverlay: import('../renderer/latexOverlay.js').LatexOverlay,
 *   getClientId: () => string,
 *   getScale: () => number,
 * }} deps
 * @returns {import('../model/types.js').Tool}
 */
export function createEraserTool(deps) {
  let erasing = false;
  /** @type {import('../model/types.js').BoardItem[]} */
  let beforeBatch = [];
  /** @type {import('../model/types.js').BoardItem[]} */
  let afterBatch = [];

  function eraseAt(wx, wy) {
    const tol = Math.max(6, 12 / deps.getScale());
    const hitIds = [];

    // Check strokes
    for (const item of deps.state.getAllActive()) {
      if (item.type === 'stroke' && hitTestStroke(item, wx, wy, tol)) {
        hitIds.push(item.id);
      }
    }

    // Check LaTeX nodes
    const latexId = deps.latexOverlay.hitTestLatex(wx, wy, Math.max(2, 4 / deps.getScale()));
    if (latexId) {
      hitIds.push(latexId);
    }

    for (const id of hitIds) {
      const prev = deps.state.get(id);
      if (!prev || prev.deleted) continue;
      const beforeCopy = cloneItem(prev);
      const deleted = deps.state.deleteLocal(id, deps.getClientId());
      if (deleted) {
        beforeBatch.push(beforeCopy);
        afterBatch.push(cloneItem(deleted));
      }
    }
  }

  function finishBatch() {
    if (beforeBatch.length > 0) {
      deps.history.push(beforeBatch, afterBatch);
    }
    erasing = false;
    beforeBatch = [];
    afterBatch = [];
  }

  return {
    id: 'eraser',
    label: 'Eraser',
    cursor: 'eraser',
    shortcut: 'E',

    onPointerDown(ev) {
      erasing = true;
      beforeBatch = [];
      afterBatch = [];
      eraseAt(ev.wx, ev.wy);
    },

    onPointerMove(ev) {
      if (!erasing) return;
      eraseAt(ev.wx, ev.wy);
    },

    onPointerUp() {
      finishBatch();
    },

    onCancel() {
      finishBatch();
    },
  };
}
