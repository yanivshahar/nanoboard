import { hitTestStroke, translateStroke } from '../model/geometry.js';
import { cloneItem } from '../core/state.js';

/**
 * Select, move, and scale tool for LaTeX nodes and freehand strokes.
 *
 * @param {{
 *   state: import('../core/state.js').BoardState,
 *   history: import('../core/history.js').HistoryManager,
 *   latexOverlay: import('../renderer/latexOverlay.js').LatexOverlay,
 *   getClientId: () => string,
 *   getScale: () => number,
 *   getSelectedId: () => string | null,
 *   setSelectedId: (id: string | null) => void,
 * }} deps
 * @returns {import('../model/types.js').Tool}
 */
export function createSelectTool(deps) {
  /** @type {'none' | 'move' | 'resize'} */
  let mode = 'none';
  /** @type {import('../model/types.js').BoardItem | null} */
  let startItem = null;
  let startWorld = { x: 0, y: 0 };
  let startResizeDist = 1;
  let moved = false;

  function findItemAt(ev) {
    if (ev.latexId) {
      const item = deps.state.get(ev.latexId);
      if (item && !item.deleted) return item;
    }
    const latexId = deps.latexOverlay.hitTestLatex(ev.wx, ev.wy, 4 / deps.getScale());
    if (latexId) {
      const item = deps.state.get(latexId);
      if (item && !item.deleted) return item;
    }
    const tol = Math.max(6, 12 / deps.getScale());
    const active = deps.state.getAllActive();
    for (let i = active.length - 1; i >= 0; i--) {
      const item = active[i];
      if (item.type === 'stroke' && hitTestStroke(item, ev.wx, ev.wy, tol)) {
        return item;
      }
    }
    return null;
  }

  function resetDrag() {
    mode = 'none';
    startItem = null;
    moved = false;
  }

  return {
    id: 'select',
    label: 'Select',
    cursor: 'default',
    shortcut: 'V',

    onPointerDown(ev) {
      // Corner resize handle on a selected LaTeX node
      if (ev.isResizeHandle && ev.latexId) {
        const item = deps.state.get(ev.latexId);
        if (item && !item.deleted && item.type === 'latex') {
          deps.setSelectedId(item.id);
          mode = 'resize';
          startItem = cloneItem(item);
          startWorld = { x: ev.wx, y: ev.wy };
          startResizeDist = Math.max(12, Math.hypot(ev.wx - item.x, ev.wy - item.y));
          moved = false;
          return;
        }
      }

      const hit = findItemAt(ev);
      if (!hit) {
        deps.setSelectedId(null);
        resetDrag();
        return;
      }

      deps.setSelectedId(hit.id);
      mode = 'move';
      startItem = cloneItem(hit);
      startWorld = { x: ev.wx, y: ev.wy };
      moved = false;
    },

    onPointerMove(ev) {
      if (mode === 'none' || !startItem) return;

      if (mode === 'move') {
        const dx = ev.wx - startWorld.x;
        const dy = ev.wy - startWorld.y;
        if (!moved && Math.hypot(dx, dy) * deps.getScale() < 2.5) return;
        moved = true;

        if (startItem.type === 'latex') {
          deps.state.upsertLocal(
            {
              ...startItem,
              x: Math.round((startItem.x + dx) * 100) / 100,
              y: Math.round((startItem.y + dy) * 100) / 100,
            },
            deps.getClientId()
          );
        } else if (startItem.type === 'stroke') {
          deps.state.upsertLocal(
            {
              ...startItem,
              points: translateStroke(startItem, dx, dy),
            },
            deps.getClientId()
          );
        }
      } else if (mode === 'resize' && startItem.type === 'latex') {
        const currDist = Math.max(12, Math.hypot(ev.wx - startItem.x, ev.wy - startItem.y));
        const ratio = currDist / startResizeDist;
        const nextScale = Math.min(4, Math.max(0.5, Math.round((startItem.scale || 1) * ratio * 100) / 100));
        if (nextScale !== (startItem.scale || 1)) {
          moved = true;
          deps.state.upsertLocal(
            {
              ...startItem,
              scale: nextScale,
            },
            deps.getClientId()
          );
        }
      }
    },

    onPointerUp() {
      if (moved && startItem) {
        const current = deps.state.get(startItem.id);
        if (current) {
          deps.history.push([startItem], [current]);
        }
      }
      resetDrag();
    },

    onCancel() {
      if (moved && startItem) {
        deps.state.upsertLocal(startItem, deps.getClientId());
      }
      resetDrag();
    },
  };
}
