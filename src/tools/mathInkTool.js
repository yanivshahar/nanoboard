import { MathInkRecognizer } from '../ink/recognizer.js';
import { MathInkStripUI } from '../ink/liveStrip.js';
import { detectScribbleErase } from '../ink/mathAst.js';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;

/**
 * Live streaming Math Ink tool (`M`):
 * - Uses **Anchored Ghost-Ink** so strokes stay rigidly where you write (never jumping under your finger).
 * - Runs 100% local in-browser Sub-Stroke BiGRU-CTC inference inside a lazy Web Worker (0 KB at startup).
 * - Supports scribble-through erasing, 1-tap top-K disambiguation pills, and 2-finger pinch-zoom mid-equation.
 *
 * @param {{
 *   stripRootEl: HTMLElement,
 *   viewport: import('../core/viewport.js').Viewport,
 *   renderer: import('../renderer/canvasRenderer.js').CanvasRenderer,
 *   getTheme: () => import('../model/types.js').ThemeMode,
 *   getColor: () => import('../model/types.js').PaletteKey,
 *   getSize: () => import('../model/types.js').StrokeSize,
 *   getKatex: () => any,
 *   getClientId: () => string,
 *   onCommitLatex: (payload: { id: null, wx: number, wy: number, content: string, mode: 'math', color: import('../model/types.js').PaletteKey }) => void,
 *   onOpenLatexEditor: (payload: { id: null, wx: number, wy: number, content: string, mode: 'math', color: import('../model/types.js').PaletteKey }) => void,
 *   onLatexDraft: (draft: { wx: number, wy: number, latex: string, color: string } | null) => void,
 *   onToast: (msg: string) => void,
 * }} deps
 * @returns {import('../model/types.js').Tool & {
 *   hasActiveInk: () => boolean,
 *   undoLastInkStroke: () => boolean,
 *   commitCurrent: () => boolean,
 *   clearSession: () => void,
 *   syncViewport: () => void,
 *   syncStyle: () => void,
 * }}
 */
export function createMathInkTool(deps) {
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let sessionStrokes = [];
  /** @type {{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem } | null} */
  let activeStroke = null;

  let currentDisplayLatex = '';
  let currentCommitLatex = '';
  let currentAlternatives = [];
  let selectedAltIdx = 0;
  let debounceTimer = null;
  let isActiveTool = false;

  const strip = new MathInkStripUI(deps.stripRootEl, {
    viewport: deps.viewport,
    getTheme: deps.getTheme,
    getColor: deps.getColor,
    getKatex: deps.getKatex,
    onSelectAlternative(alt) {
      currentDisplayLatex = alt.display;
      currentCommitLatex = alt.commit;
      broadcastLiveDraft();
    },
    onUndoStroke() {
      undoLastInkStroke();
    },
    onClear() {
      clearSession();
    },
    onEditRaw() {
      openInEditor();
    },
    onCommit() {
      commitCurrent();
    },
  });

  const recognizer = new MathInkRecognizer({
    onStatus(info) {
      strip.setModelStatus(info);
    },
  });

  function computeSessionBounds() {
    if (sessionStrokes.length === 0 && !activeStroke) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const all = activeStroke ? [...sessionStrokes, activeStroke] : sessionStrokes;
    for (const s of all) {
      for (const pt of s.rawPoints) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] > maxY) maxY = pt[1];
      }
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }

  function syncCanvasGhostInk() {
    const items = sessionStrokes.map((s) => s.drawItem);
    if (activeStroke) items.push(activeStroke.drawItem);
    deps.renderer.setLocalInkDraft(items.length > 0 ? items : null);
  }

  function broadcastLiveDraft() {
    const bounds = computeSessionBounds();
    if (!bounds || !currentDisplayLatex) {
      deps.onLatexDraft(null);
      return;
    }
    deps.onLatexDraft({
      wx: round2(bounds.minX),
      wy: round2(bounds.minY),
      latex: currentDisplayLatex,
      color: deps.getColor(),
    });
  }

  function scheduleRecognition() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (sessionStrokes.length === 0) {
      currentDisplayLatex = '';
      currentCommitLatex = '';
      currentAlternatives = [];
      selectedAltIdx = 0;
      strip.update({
        anchor: null,
        strokeCount: 0,
        recognizing: false,
        displayLatex: '',
        alternatives: [],
        selectedIdx: 0,
        latencyMs: 0,
      });
      deps.onLatexDraft(null);
      return;
    }

    const bounds = computeSessionBounds();
    strip.update({
      anchor: bounds,
      strokeCount: sessionStrokes.length,
      recognizing: true,
    });

    const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      try {
        const res = await recognizer.recognize(snapshot, 5);
        if (res.stale) return;
        // Ignore if session was cleared while in-flight
        if (sessionStrokes.length === 0) return;

        currentDisplayLatex = res.displayLatex || '';
        currentCommitLatex = res.commitLatex || currentDisplayLatex;
        currentAlternatives = res.alternatives || [];
        selectedAltIdx = 0;

        strip.update({
          anchor: computeSessionBounds(),
          strokeCount: sessionStrokes.length,
          recognizing: false,
          displayLatex: currentDisplayLatex,
          alternatives: currentAlternatives,
          selectedIdx: 0,
          latencyMs: res.latencyMs || 0,
        });
        broadcastLiveDraft();
      } catch (err) {
        strip.update({ recognizing: false });
        deps.onToast(err?.message || 'Math recognition error');
      }
    }, RECOGNIZE_DEBOUNCE_MS);
  }

  function undoLastInkStroke() {
    if (sessionStrokes.length === 0) return false;
    sessionStrokes.pop();
    syncCanvasGhostInk();
    scheduleRecognition();
    return true;
  }

  function clearSession() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    sessionStrokes = [];
    activeStroke = null;
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    selectedAltIdx = 0;
    syncCanvasGhostInk();
    deps.onLatexDraft(null);
    strip.update({
      anchor: null,
      strokeCount: 0,
      recognizing: false,
      displayLatex: '',
      alternatives: [],
      selectedIdx: 0,
      latencyMs: 0,
    });
  }

  function commitCurrent() {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeSessionBounds();
    if (!content || !bounds) return false;

    const wx = bounds.minX;
    const wy = bounds.minY;
    const color = deps.getColor();
    clearSession();
    deps.onCommitLatex({ id: null, wx, wy, content, mode: 'math', color });
    return true;
  }

  function openInEditor() {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeSessionBounds();
    if (!bounds) return;
    const wx = bounds.minX;
    const wy = bounds.minY;
    const color = deps.getColor();
    clearSession();
    deps.onOpenLatexEditor({ id: null, wx, wy, content, mode: 'math', color });
  }

  return {
    id: 'mathink',
    label: 'Math Ink',
    cursor: 'crosshair',
    shortcut: 'M',

    onActivate() {
      isActiveTool = true;
      recognizer.preload();
      strip.show();
    },

    onDeactivate() {
      isActiveTool = false;
      activeStroke = null;
      if (currentCommitLatex || currentDisplayLatex) {
        commitCurrent();
      } else {
        clearSession();
      }
      strip.hide();
    },

    onPointerDown(ev) {
      if (!isActiveTool) {
        isActiveTool = true;
        recognizer.preload();
        strip.show();
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      const id = makeId('ink');
      const pt = /** @type {[number, number]} */ ([round2(ev.wx), round2(ev.wy)]);
      activeStroke = {
        id,
        rawPoints: [pt],
        drawItem: {
          id,
          type: 'stroke',
          color: deps.getColor(),
          size: deps.getSize(),
          points: [[pt[0], pt[1], round2(ev.pressure)]],
          updatedAt: Date.now(),
          updatedBy: deps.getClientId(),
          deleted: false,
        },
      };
      syncCanvasGhostInk();
    },

    onPointerMove(ev) {
      if (!activeStroke) return;
      const pts = activeStroke.rawPoints;
      const last = pts[pts.length - 1];
      const dx = ev.wx - last[0];
      const dy = ev.wy - last[1];
      // Keep raw fidelity (much finer than pen thinning!) while skipping pure zero-move events
      if (dx * dx + dy * dy < 0.25) return;

      const x = round2(ev.wx);
      const y = round2(ev.wy);
      pts.push([x, y]);
      activeStroke.drawItem.points.push([x, y, round2(ev.pressure)]);
      syncCanvasGhostInk();
    },

    onPointerUp() {
      if (!activeStroke) return;
      const finished = activeStroke;
      activeStroke = null;

      // Check scribble-through erase gesture against existing session strokes
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);
      const eraseIndices = detectScribbleErase(finished.rawPoints, existingRaw);
      if (eraseIndices && eraseIndices.length > 0) {
        const dropSet = new Set(eraseIndices);
        sessionStrokes = sessionStrokes.filter((_, idx) => !dropSet.has(idx));
        deps.onToast(`Erased ${eraseIndices.length} stroke${eraseIndices.length === 1 ? '' : 's'}`);
      } else {
        sessionStrokes.push(finished);
      }

      syncCanvasGhostInk();
      scheduleRecognition();
    },

    // CRITICAL MOBILE RULE: cancel ONLY the current active stroke so 2-finger pinch-zoom
    // works smoothly mid-equation without wiping your strokes!
    onCancel() {
      if (!activeStroke) return;
      activeStroke = null;
      syncCanvasGhostInk();
    },

    hasActiveInk() {
      return sessionStrokes.length > 0;
    },

    undoLastInkStroke,
    commitCurrent,
    clearSession,

    syncViewport() {
      if (strip.isVisible()) strip.reposition();
    },

    syncStyle() {
      if (strip.isVisible()) strip.render();
    },
  };
}
