import { cloneItem } from '../core/state.js?v=17';
import { round2 } from '../core/id.js';

const DRAG_SYNC_THROTTLE_MS = 75;

/**
 * Shared, transient LaTeX-node drag controller used by both `Select (V)` (immediate move)
 * and `Math Ink (M)` (fast press-and-hold move).
 *
 * Keeps DOM motion at 60fps via `latexOverlay.applyPreview`, throttles remote sync,
 * pushes one clean Undo entry on drop, and never resurrects remotely deleted items on cancel.
 *
 * @param {{
 *   state: import('../core/state.js').BoardState,
 *   latexOverlay: import('../renderer/latexOverlay.js').LatexOverlay,
 *   stageEl?: HTMLElement | null,
 *   getClientId: () => string,
 *   getViewportScale: () => number,
 *   onLocalOpStart?: () => void,
 *   onLocalOpEnd?: () => void,
 *   onCommitMove: (before: import('../model/types.js').LatexItem, after: import('../model/types.js').LatexItem) => void,
 *   visualFeedback?: boolean,
 * }} deps
 */
export function createNodeDragController(deps) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let holdTimer = null;

  /**
   * @type {{
   *   id: string,
   *   startItem: import('../model/types.js').LatexItem,
   *   latestItem: import('../model/types.js').LatexItem,
   *   startWx: number,
   *   startWy: number,
   *   lastSyncAt: number,
   *   didSync: boolean,
   *   moved: boolean,
   * } | null}
   */
  let drag = null;

  function clearHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  }

  function applyDragVisuals(id) {
    if (!deps.visualFeedback) return;
    deps.latexOverlay.setDraggingId(id);
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('math-ink-dragging', Boolean(id));
    }
    if (deps.stageEl) {
      deps.stageEl.style.cursor = id ? 'move' : '';
    }
  }

  function start(latexId, wx, wy, opts = {}) {
    clearHold();
    const item = deps.state.get(latexId);
    if (!item || item.deleted || item.type !== 'latex') return false;

    drag = {
      id: item.id,
      startItem: /** @type {import('../model/types.js').LatexItem} */ (cloneItem(item)),
      latestItem: /** @type {import('../model/types.js').LatexItem} */ (cloneItem(item)),
      startWx: wx,
      startWy: wy,
      lastSyncAt: 0,
      didSync: false,
      moved: false,
    };

    applyDragVisuals(item.id);

    if (opts.haptic) {
      try {
        navigator.vibrate?.(10);
      } catch {
        // Ignore on browsers without vibration support
      }
    }
    return true;
  }

  /**
   * Arm a press-and-hold move; invokes `onActivate()` right when the hold threshold elapses.
   * @param {{ latexId: string, wx: number, wy: number, delayMs: number, canStart: () => boolean, onActivate?: () => void }} params
   */
  function armHold({ latexId, wx, wy, delayMs, canStart, onActivate }) {
    clearHold();
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (!canStart()) return;
      if (start(latexId, wx, wy, { haptic: true })) {
        onActivate?.();
      }
    }, delayMs);
  }

  /**
   * Advance active drag position. Returns `true` if a drag is active and consumed the move.
   * @param {number} wx
   * @param {number} wy
   * @param {number} [minMovePx=2]
   * @returns {boolean}
   */
  function move(wx, wy, minMovePx = 2) {
    if (!drag) return false;
    const dx = wx - drag.startWx;
    const dy = wy - drag.startWy;
    if (!drag.moved && Math.hypot(dx, dy) * deps.getViewportScale() < minMovePx) {
      return true;
    }
    drag.moved = true;

    const nx = round2(drag.startItem.x + dx);
    const ny = round2(drag.startItem.y + dy);
    deps.latexOverlay.applyPreview(drag.id, { x: nx, y: ny });

    // Merge onto latest state copy so concurrent remote content/color updates aren't clobbered
    const current = deps.state.get(drag.id);
    const base = current && !current.deleted && current.type === 'latex' ? current : drag.startItem;
    drag.latestItem = { ...base, x: nx, y: ny };

    const now = Date.now();
    if (now - drag.lastSyncAt >= DRAG_SYNC_THROTTLE_MS) {
      drag.lastSyncAt = now;
      drag.didSync = true;
      deps.onLocalOpStart?.();
      deps.state.upsertLocal(drag.latestItem, deps.getClientId());
      deps.onLocalOpEnd?.();
    }
    return true;
  }

  /**
   * Finish or cancel active drag. Returns `{ id, moved }` if a drag was active, else `null`.
   * @param {boolean} commit
   * @returns {{ id: string, moved: boolean } | null}
   */
  function end(commit) {
    clearHold();
    if (!drag) return null;
    const d = drag;
    drag = null;
    applyDragVisuals(null);

    if (commit && d.moved) {
      const current = deps.state.get(d.id);
      if (current && current.deleted) {
        return { id: d.id, moved: false };
      }
      const base = current && current.type === 'latex' ? current : d.startItem;
      const finalItem = { ...base, x: d.latestItem.x, y: d.latestItem.y };
      deps.onLocalOpStart?.();
      const saved = deps.state.upsertLocal(finalItem, deps.getClientId());
      deps.onLocalOpEnd?.();
      deps.onCommitMove(d.startItem, /** @type {import('../model/types.js').LatexItem} */ (saved));
      return { id: d.id, moved: true };
    }

    if (!commit && d.moved) {
      const current = deps.state.get(d.id);
      // Never resurrect an item that was deleted remotely while dragging
      if (current && !current.deleted && current.type === 'latex') {
        deps.latexOverlay.applyPreview(d.id, { x: d.startItem.x, y: d.startItem.y });
        if (d.didSync && current.updatedBy === deps.getClientId()) {
          deps.onLocalOpStart?.();
          deps.state.upsertLocal({ ...current, x: d.startItem.x, y: d.startItem.y }, deps.getClientId());
          deps.onLocalOpEnd?.();
        }
      }
    }

    return { id: d.id, moved: false };
  }

  return {
    isActive: () => Boolean(drag),
    getActiveId: () => (drag ? drag.id : null),
    start,
    armHold,
    clearHold,
    move,
    commit: () => end(true),
    cancel: () => end(false),
  };
}
