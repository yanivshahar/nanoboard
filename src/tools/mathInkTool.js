import { MathInkRecognizer } from '../ink/recognizer.js?v=6';
import { MathInkStripUI } from '../ink/liveStrip.js?v=6';
import { detectScribbleErase, shouldAutoCommitNewStroke } from '../ink/mathAst.js?v=6';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;
const TOUCH_HINT_KEY = 'nanoboard.mathink.hintShown';

/**
 * Live streaming Math Ink tool (`M`):
 * - Uses **Anchored Ghost-Ink** so strokes stay rigidly where you write (never jumping under your finger).
 * - Docked slim `44px` top bar never covers `\int_a^b` limits or flips top↔bottom.
 * - Switching to `Pan (H)` pauses cleanly without committing; switching to any other tool finishes cleanly.
 * - Supports 2-finger pinch-zoom mid-equation, mobile `− 100% +` pill, undoable Clear,
 *   scale-invariant scribble-through erase, and 1-tap top-K disambiguation.
 *
 * @param {{
 *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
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
 */
export function createMathInkTool(deps) {
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let sessionStrokes = [];
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let lastClearedStrokes = [];
  /** @type {{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem, startSx: number, startSy: number, shown: boolean } | null} */
  let activeStroke = null;

  let currentDisplayLatex = '';
  let currentCommitLatex = '';
  let currentAlternatives = [];
  let debounceTimer = null;
  let needsRecognize = false;
  let isActiveTool = false;
  let nearCapNotified = false;
  let touchHintShown = false;

  try {
    touchHintShown = Boolean(window.sessionStorage?.getItem(TOUCH_HINT_KEY));
  } catch {
    touchHintShown = false;
  }

  const strip = new MathInkStripUI(deps.stripRootEl, {
    viewport: deps.viewport,
    getTheme: deps.getTheme,
    getColor: deps.getColor,
    getKatex: deps.getKatex,
    onSelectAlternative(alt) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      needsRecognize = false;
      recognizer.cancel();
      currentDisplayLatex = alt.display;
      currentCommitLatex = alt.commit;
      strip.update({ recognizing: false });
      broadcastLiveDraft();
    },
    onUndoStroke() {
      undoLastInkStroke();
    },
    onClear() {
      clearSession(true);
    },
    onEditRaw() {
      openInEditor();
    },
    onCommit() {
      void commitCurrent();
    },
  });

  const recognizer = new MathInkRecognizer({
    onStatus(info) {
      strip.setModelStatus(info);
    },
  });

  // Prevent zombie bar/ghost-ink when switching `mathink -> pan -> pen` (P0 lifecycle guard)
  deps.bus.on('tool:change', ({ toolId }) => {
    if (toolId === 'mathink' || toolId === 'pan') return;
    if (!strip.isVisible() && sessionStrokes.length === 0) return;
    finishAndHide();
  });

  function computeSessionBounds() {
    if (sessionStrokes.length === 0 && !activeStroke) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const all = activeStroke && activeStroke.shown ? [...sessionStrokes, activeStroke] : sessionStrokes;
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
    if (activeStroke && activeStroke.shown) items.push(activeStroke.drawItem);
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

  function applyRecognitionResult(res) {
    needsRecognize = false;
    currentDisplayLatex = res.displayLatex || '';
    currentCommitLatex = res.commitLatex || currentDisplayLatex;
    currentAlternatives = res.alternatives || [];
    const nearCap = Boolean(res.maxPoints && res.pointCount >= res.maxPoints * 0.85);
    if (nearCap && !nearCapNotified) {
      nearCapNotified = true;
      deps.onToast('Equation getting long — tap ✓ to place & continue');
    } else if (!nearCap) {
      nearCapNotified = false;
    }

    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      recognizing: false,
      displayLatex: currentDisplayLatex,
      alternatives: currentAlternatives,
      selectedIdx: 0,
      nearCap,
    });
    broadcastLiveDraft();
  }

  function scheduleRecognition() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (sessionStrokes.length === 0) {
      needsRecognize = false;
      nearCapNotified = false;
      currentDisplayLatex = '';
      currentCommitLatex = '';
      currentAlternatives = [];
      strip.update({
        strokeCount: 0,
        canUndoClear: lastClearedStrokes.length > 0,
        recognizing: false,
        displayLatex: '',
        alternatives: [],
        selectedIdx: 0,
        nearCap: false,
      });
      deps.onLatexDraft(null);
      return;
    }

    needsRecognize = true;
    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      recognizing: true,
    });

    const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      try {
        const res = await recognizer.recognize(snapshot, 5);
        if (res.stale || sessionStrokes.length === 0) return;
        applyRecognitionResult(res);
      } catch (err) {
        needsRecognize = false;
        strip.update({ recognizing: false });
        deps.onToast(err?.message || 'Math recognition error');
      }
    }, RECOGNIZE_DEBOUNCE_MS);
  }

  function undoLastInkStroke() {
    if (sessionStrokes.length === 0) {
      if (lastClearedStrokes.length === 0) return false;
      sessionStrokes = lastClearedStrokes;
      lastClearedStrokes = [];
      syncCanvasGhostInk();
      scheduleRecognition();
      deps.onToast('Restored cleared ink');
      return true;
    }
    recognizer.cancel();
    sessionStrokes.pop();
    syncCanvasGhostInk();
    scheduleRecognition();
    return true;
  }

  /**
   * Clear current ghost-ink session. Stashes strokes when `allowUndo=true` so
   * an accidental Clear tap can be undone with a single tap on Undo.
   * @param {boolean} [allowUndo=false]
   */
  function clearSession(allowUndo = false) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    recognizer.cancel();
    needsRecognize = false;
    nearCapNotified = false;

    if (allowUndo && sessionStrokes.length > 0) {
      lastClearedStrokes = sessionStrokes.slice();
    } else if (!allowUndo) {
      lastClearedStrokes = [];
    }

    sessionStrokes = [];
    activeStroke = null;
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    syncCanvasGhostInk();
    deps.onLatexDraft(null);
    strip.update({
      strokeCount: 0,
      canUndoClear: lastClearedStrokes.length > 0,
      recognizing: false,
      displayLatex: '',
      alternatives: [],
      selectedIdx: 0,
      nearCap: false,
    });

    if (!isActiveTool) {
      strip.hide();
    }
  }

  async function commitCurrent() {
    if (sessionStrokes.length === 0) return false;

    // If user tapped ✓ or Enter right after finishing a stroke (<110ms), flush pending recognition first!
    if (debounceTimer || needsRecognize) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
      try {
        const res = await recognizer.recognize(snapshot, 5);
        if (!res.stale && sessionStrokes.length > 0) {
          applyRecognitionResult(res);
        }
      } catch {
        // Fall through to best available recognition
      }
    }

    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeSessionBounds();
    if (!content || !bounds) return false;

    const wx = bounds.minX;
    const wy = bounds.minY;
    const color = deps.getColor();
    clearSession(false);
    deps.onCommitLatex({ id: null, wx, wy, content, mode: 'math', color });
    return true;
  }

  /**
   * Synchronously commit the current recognized equation onto the board while keeping
   * an already-started `activeStroke` alive as stroke #1 of the next line/equation.
   */
  function autoCommitPreviousLine() {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    if (!content || sessionStrokes.length === 0) return false;

    // Bounds of ONLY the completed previous-line strokes (excluding activeStroke!)
    let minX = Infinity;
    let minY = Infinity;
    for (const s of sessionStrokes) {
      for (const pt of s.rawPoints) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minY) minY = pt[1];
      }
    }
    if (!Number.isFinite(minX)) return false;

    const savedActive = activeStroke;
    clearSession(false);
    activeStroke = savedActive;
    deps.onCommitLatex({
      id: null,
      wx: minX,
      wy: minY,
      content,
      mode: 'math',
      color: deps.getColor(),
    });
    return true;
  }

  function finishAndHide() {
    activeStroke = null;
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeSessionBounds();
    clearSession(false);
    if (content && bounds) {
      deps.onCommitLatex({ id: null, wx: bounds.minX, wy: bounds.minY, content, mode: 'math', color: deps.getColor() });
    }
    strip.hide();
  }

  function openInEditor() {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeSessionBounds();
    if (!bounds) return;
    const wx = bounds.minX;
    const wy = bounds.minY;
    const color = deps.getColor();
    clearSession(false);
    deps.onOpenLatexEditor({ id: null, wx, wy, content, mode: 'math', color });
  }

  function resetForRoom() {
    clearSession(false);
    if (!isActiveTool) {
      strip.hide();
    }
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

    /**
     * Switching to `pan` pauses Math Ink without committing your unfinished equation.
     * Switching to any other tool commits recognized math cleanly and hides the bar.
     * @param {string} [nextToolId]
     */
    onDeactivate(nextToolId) {
      isActiveTool = false;
      activeStroke = null;
      if (nextToolId === 'pan' && sessionStrokes.length > 0) {
        syncCanvasGhostInk();
        return;
      }
      finishAndHide();
    },

    onPointerDown(ev) {
      strip.closeAlts();
      lastClearedStrokes = [];

      if (!isActiveTool) {
        isActiveTool = true;
        recognizer.preload();
        strip.show();
      }

      if (!touchHintShown && ev.originalEvent?.pointerType === 'touch') {
        touchHintShown = true;
        try {
          window.sessionStorage?.setItem(TOUCH_HINT_KEY, '1');
        } catch {
          // ignore storage restrictions
        }
        deps.onToast('2 fingers or Pan tool to move · Scribble to erase');
      }

      // Defer drawing & debounce cancellation until finger moves > 2.5px or lifts,
      // so finger-1 landing briefly before finger-2 in a pinch never flickers a dot
      // or cancels pending recognition.
      const id = makeId('ink');
      const pt = /** @type {[number, number]} */ ([round2(ev.wx), round2(ev.wy)]);
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);
      const startsNewLine =
        sessionStrokes.length > 0 &&
        Boolean((currentCommitLatex || currentDisplayLatex).trim()) &&
        shouldAutoCommitNewStroke(pt, existingRaw, deps.viewport.scale);

      activeStroke = {
        id,
        rawPoints: [pt],
        startSx: ev.sx,
        startSy: ev.sy,
        shown: false,
        startsNewLine,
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
    },

    onPointerMove(ev) {
      if (!activeStroke) return;
      if (!activeStroke.shown) {
        if (Math.hypot(ev.sx - activeStroke.startSx, ev.sy - activeStroke.startSy) >= 2.5) {
          activeStroke.shown = true;
          if (activeStroke.startsNewLine) {
            activeStroke.startsNewLine = false;
            autoCommitPreviousLine();
          } else if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
        }
      }

      const pts = activeStroke.rawPoints;
      const last = pts[pts.length - 1];
      const dx = ev.wx - last[0];
      const dy = ev.wy - last[1];
      if (dx * dx + dy * dy < 0.25) return;

      const x = round2(ev.wx);
      const y = round2(ev.wy);
      pts.push([x, y]);
      activeStroke.drawItem.points.push([x, y, round2(ev.pressure)]);
      if (activeStroke.shown) {
        syncCanvasGhostInk();
      }
    },

    onPointerUp() {
      if (!activeStroke) return;
      if (activeStroke.startsNewLine) {
        activeStroke.startsNewLine = false;
        autoCommitPreviousLine();
      }
      const finished = activeStroke;
      finished.shown = true;
      activeStroke = null;

      // Scale-invariant scribble-through erase gesture against existing strokes
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);
      const eraseIndices = detectScribbleErase(finished.rawPoints, existingRaw, deps.viewport.scale);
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
    // works mid-equation without wiping your strokes OR stalling pending recognition!
    onCancel() {
      if (!activeStroke) return;
      const wasShown = activeStroke.shown;
      activeStroke = null;
      if (wasShown) {
        syncCanvasGhostInk();
      }
      if (needsRecognize && !debounceTimer && sessionStrokes.length > 0) {
        scheduleRecognition();
      }
    },

    hasActiveInk() {
      return sessionStrokes.length > 0 || lastClearedStrokes.length > 0;
    },

    undoLastInkStroke,
    commitCurrent,
    clearSession,
    resetForRoom,

    syncViewport() {
      if (strip.isVisible()) strip.syncZoom();
    },

    syncStyle() {
      if (strip.isVisible()) strip.render();
    },
  };
}
