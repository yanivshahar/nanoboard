import { hitTestStroke, translateStroke } from '../model/geometry.js';
import { cloneItem } from '../core/state.js?v=17';
import { createNodeDragController } from './nodeDrag.js?v=19';

const SYNC_THROTTLE_MS = 75;
const MIN_LATEX_SCALE = 0.2;
const MAX_LATEX_SCALE = 8.0;

/**
 * Select, move, scale, and width-resize tool for LaTeX nodes and freehand strokes.
 * Updates DOM locally at 60fps during drag/resize and throttles state/network commits
 * so older phones and remote peers stay silky smooth.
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
  /** @type {'none' | 'move' | 'scale' | 'width'} */
  let mode = 'none';
  /** @type {import('../model/types.js').BoardItem | null} */
  let startItem = null;
  /** @type {import('../model/types.js').BoardItem | null} */
  let latestItem = null;
  let startWorld = { x: 0, y: 0 };
  let startResizeDist = 20;
  let startWidth = 240;
  let lastScale = 1;
  let lastWidth = 240;
  let lastSyncAt = 0;
  let didSync = false;
  let moved = false;

  const latexDrag = createNodeDragController({
    state: deps.state,
    latexOverlay: deps.latexOverlay,
    getClientId: deps.getClientId,
    getViewportScale: deps.getScale,
    onCommitMove: (before, after) => deps.history.push([before], [after], { positionOnly: true }),
    visualFeedback: false,
  });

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

  function startScaleResize(item, ev) {
    deps.setSelectedId(item.id);
    mode = 'scale';
    startItem = cloneItem(item);
    latestItem = cloneItem(item);
    startWorld = { x: ev.wx, y: ev.wy };
    startResizeDist = Math.max(20, Math.hypot(ev.wx - item.x, ev.wy - item.y));
    lastScale = item.scale || 1;
    lastSyncAt = 0;
    didSync = false;
    moved = false;
  }

  function startWidthResize(item, ev) {
    deps.setSelectedId(item.id);
    mode = 'width';
    startItem = cloneItem(item);
    latestItem = cloneItem(item);
    startWorld = { x: ev.wx, y: ev.wy };
    startWidth = item.width || deps.latexOverlay.getNodeUnscaledWidth(item.id);
    lastWidth = startWidth;
    lastSyncAt = 0;
    didSync = false;
    moved = false;
  }

  function maybeSync(nextItem, force = false) {
    latestItem = nextItem;
    const now = Date.now();
    if (!force && now - lastSyncAt < SYNC_THROTTLE_MS) return;
    lastSyncAt = now;
    didSync = true;
    deps.state.upsertLocal(nextItem, deps.getClientId());
  }

  function resetDrag() {
    mode = 'none';
    startItem = null;
    latestItem = null;
    didSync = false;
    moved = false;
  }

  return {
    id: 'select',
    label: 'Select',
    cursor: 'default',
    shortcut: 'V',

    onPointerDown(ev) {
      // 1. Explicit corner scale handle hit
      if (ev.isResizeHandle && ev.latexId) {
        const item = deps.state.get(ev.latexId);
        if (item && !item.deleted && item.type === 'latex') {
          startScaleResize(item, ev);
          return;
        }
      }

      // 2. Explicit right-edge width handle hit (mixed text boxes)
      if (ev.isWidthHandle && ev.latexId) {
        const item = deps.state.get(ev.latexId);
        if (item && !item.deleted && item.type === 'latex') {
          startWidthResize(item, ev);
          return;
        }
      }

      // 3. Proximity fallback for handles on the currently selected LaTeX node (mobile finger friendly)
      const currentSelectedId = deps.getSelectedId();
      if (currentSelectedId) {
        const handleKind = deps.latexOverlay.getSelectedHandleHit(
          currentSelectedId,
          ev.wx,
          ev.wy,
          deps.getScale()
        );
        if (handleKind) {
          const item = deps.state.get(currentSelectedId);
          if (item && !item.deleted && item.type === 'latex') {
            if (handleKind === 'scale') startScaleResize(item, ev);
            else startWidthResize(item, ev);
            return;
          }
        }
      }

      // 4. Select & move item under pointer
      const hit = findItemAt(ev);
      if (!hit) {
        deps.setSelectedId(null);
        latexDrag.cancel();
        resetDrag();
        return;
      }

      deps.setSelectedId(hit.id);
      if (hit.type === 'latex') {
        resetDrag();
        latexDrag.start(hit.id, ev.wx, ev.wy);
        return;
      }

      mode = 'move';
      startItem = cloneItem(hit);
      latestItem = cloneItem(hit);
      startWorld = { x: ev.wx, y: ev.wy };
      lastSyncAt = 0;
      didSync = false;
      moved = false;
    },

    onPointerMove(ev) {
      if (latexDrag.move(ev.wx, ev.wy, 2.5)) return;
      if (mode === 'none' || !startItem) return;

      if (mode === 'move' && startItem.type === 'stroke') {
        const dx = ev.wx - startWorld.x;
        const dy = ev.wy - startWorld.y;
        if (!moved && Math.hypot(dx, dy) * deps.getScale() < 2.5) return;
        moved = true;
        maybeSync({ ...startItem, points: translateStroke(startItem, dx, dy) });
      } else if (mode === 'scale' && startItem.type === 'latex') {
        const currDist = Math.max(12, Math.hypot(ev.wx - startItem.x, ev.wy - startItem.y));
        const ratio = currDist / startResizeDist;
        const nextScale = Math.min(
          MAX_LATEX_SCALE,
          Math.max(MIN_LATEX_SCALE, Math.round((startItem.scale || 1) * ratio * 100) / 100)
        );
        if (nextScale !== lastScale) {
          lastScale = nextScale;
          moved = true;
          deps.latexOverlay.applyPreview(startItem.id, { scale: nextScale });
          maybeSync({ ...startItem, scale: nextScale });
        }
      } else if (mode === 'width' && startItem.type === 'latex') {
        const nodeScale = startItem.scale || 1;
        const deltaUnscaled = (ev.wx - startWorld.x) / nodeScale;
        const nextWidth = Math.round(Math.min(900, Math.max(110, startWidth + deltaUnscaled)));
        if (nextWidth !== lastWidth) {
          lastWidth = nextWidth;
          moved = true;
          deps.latexOverlay.applyPreview(startItem.id, { width: nextWidth });
          maybeSync({ ...startItem, width: nextWidth });
        }
      }
    },

    onPointerUp() {
      if (latexDrag.commit()) return;
      if (moved && startItem && latestItem) {
        const current = deps.state.get(startItem.id);
        if (!current || !current.deleted) {
          const finalSaved = deps.state.upsertLocal(latestItem, deps.getClientId());
          deps.history.push([startItem], [finalSaved]);
        }
      }
      resetDrag();
    },

    onCancel() {
      if (latexDrag.cancel()) return;
      if (moved && startItem) {
        const current = deps.state.get(startItem.id);
        if (current && !current.deleted && didSync && current.updatedBy === deps.getClientId()) {
          deps.state.upsertLocal(startItem, deps.getClientId());
        } else if (startItem.type === 'latex') {
          deps.latexOverlay.applyPreview(startItem.id, {
            x: startItem.x,
            y: startItem.y,
            scale: startItem.scale || 1,
            width: startItem.width,
          });
        }
      }
      resetDrag();
    },
  };
}
