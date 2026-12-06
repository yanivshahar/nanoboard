import { thinStrokePoints } from '../model/geometry.js';

function makeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 's-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * Lightweight math-scribble pen tool.
 * Captures thinned world coordinates, streams live draft strokes to peers,
 * and supports single-tap dots (for i, j, multiplication dots).
 *
 * @param {{
 *   state: import('../core/state.js').BoardState,
 *   history: import('../core/history.js').HistoryManager,
 *   renderer: import('../renderer/canvasRenderer.js').CanvasRenderer,
 *   getClientId: () => string,
 *   getColor: () => import('../model/types.js').PaletteKey,
 *   getSize: () => import('../model/types.js').StrokeSize,
 *   getScale: () => number,
 *   onDraftStroke: (stroke: import('../model/types.js').StrokeItem | null) => void,
 * }} deps
 * @returns {import('../model/types.js').Tool}
 */
export function createPenTool(deps) {
  /** @type {import('../model/types.js').StrokeItem | null} */
  let draft = null;
  let lastBroadcast = 0;

  function roundCoord(n) {
    return Math.round(n * 100) / 100;
  }

  function broadcastDraft(force = false) {
    const now = Date.now();
    if (!force && now - lastBroadcast < 65) return;
    lastBroadcast = now;
    deps.onDraftStroke(draft);
  }

  return {
    id: 'pen',
    label: 'Pen',
    cursor: 'crosshair',
    shortcut: 'P',

    onPointerDown(ev) {
      draft = {
        id: makeId(),
        type: 'stroke',
        color: deps.getColor(),
        size: deps.getSize(),
        points: [[roundCoord(ev.wx), roundCoord(ev.wy), roundCoord(ev.pressure)]],
        updatedAt: Date.now(),
        updatedBy: deps.getClientId(),
        deleted: false,
      };
      deps.renderer.setLocalDraft(draft);
      broadcastDraft(true);
    },

    onPointerMove(ev) {
      if (!draft) return;
      const pts = draft.points;
      const last = pts[pts.length - 1];
      const minStep = Math.max(0.8, 1.8 / deps.getScale());
      const dx = ev.wx - last[0];
      const dy = ev.wy - last[1];
      if (dx * dx + dy * dy < minStep * minStep) return;

      pts.push([roundCoord(ev.wx), roundCoord(ev.wy), roundCoord(ev.pressure)]);
      deps.renderer.setLocalDraft(draft);
      broadcastDraft(false);
    },

    onPointerUp() {
      if (!draft) return;
      const finalized = {
        ...draft,
        points: thinStrokePoints(draft.points, Math.max(0.8, 1.4 / deps.getScale())),
      };
      draft = null;
      deps.renderer.setLocalDraft(null);
      deps.onDraftStroke(null);

      const saved = deps.state.upsertLocal(finalized, deps.getClientId());
      deps.history.push([null], [saved]);
    },

    onCancel() {
      if (!draft) return;
      draft = null;
      deps.renderer.setLocalDraft(null);
      deps.onDraftStroke(null);
    },
  };
}
