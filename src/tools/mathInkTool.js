import { MathInkRecognizer } from '../ink/recognizer.js?v=28';
import { MathInkStripUI } from '../ink/liveStrip.js?v=29';
import {
  computeStrokesBounds,
  computeCommittedPlacement,
  detectScribbleErase,
  findContinuationTarget,
  shouldAutoCommitNewStroke,
} from '../ink/geometry.js?v=13';
import { adaptRecognitionAlternatives } from '../ink/mathAst.js?v=27';
import { isValidKatex } from '../model/latex.js?v=19';
import { createNodeDragController } from './nodeDrag.js?v=19';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;
const HOLD_MOVE_MOUSE_MS = 170;
const HOLD_MOVE_TOUCH_MS = 210;

/**
 * Live streaming Math Ink tool (`M`).
 * See `docs/math-ink-features.md` for the feature registry, module boundaries, and invariants.
 *
 * Minimal 2-state core (`mode.kind`):
 * - `idle`    : no live ghost ink on canvas (optional `lastCommit` ref keeps top-3 fix chips &
 *               honest Undo-back-to-ink available until the next edit)
 * - `drawing` : active ghost-ink session (`append: null` for a new equation, or `append: {...}`
 *               when continuing off the right edge of a committed equation)
 *
 * @param {{
 *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
 *   state: import('../core/state.js').BoardState,
 *   stageEl?: HTMLElement | null,
 *   stripRootEl: HTMLElement,
 *   viewport: import('../core/viewport.js').Viewport,
 *   renderer: import('../renderer/canvasRenderer.js').CanvasRenderer,
 *   latexOverlay: import('../renderer/latexOverlay.js').LatexOverlay,
 *   getTheme: () => import('../model/types.js').ThemeMode,
 *   getColor: () => import('../model/types.js').PaletteKey,
 *   getSize: () => import('../model/types.js').StrokeSize,
 *   getKatex: () => any,
 *   getClientId: () => string,
 *   modelId?: string,
 *   autoCommit?: boolean,
 *   onAutoCommitChange?: (enabled: boolean) => void,
 *   onResetView: () => void,
 *   onUndoBoard: () => boolean,
 *   onCommitMove?: (before: import('../model/types.js').LatexItem, after: import('../model/types.js').LatexItem) => void,
 *   onCommitLatex: (payload: {
 *     id: string | null,
 *     wx?: number,
 *     wy?: number,
 *     content: string,
 *     mode: import('../model/types.js').LatexMode,
 *     color: import('../model/types.js').PaletteKey,
 *     scale?: number,
 *   }) => import('../model/types.js').LatexItem | null,
 *   onOpenLatexEditor: (...args: Parameters<import('../ui/latexEditor.js').LatexEditorUI['open']>) => void,
 *   onLatexDraft: (draft: { wx: number, wy: number, latex: string, color: string, scale?: number } | null) => void,
 *   onToast: (msg: string) => void,
 * }} deps
 */
export function createMathInkTool(deps) {
  /**
   * @typedef {{
   *   targetId: string,
   *   prefix: string,
   * }} AppendTarget
   */

  /** @type {{ kind: 'idle' } | { kind: 'drawing', append: AppendTarget | null }} */
  let mode = { kind: 'idle' };

  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let sessionStrokes = [];
  /** @type {{ strokes: typeof sessionStrokes, append: AppendTarget | null } | null} */
  let lastCleared = null;
  /** @type {any} */
  let activeStroke = null;
  let tapStrokeId = null;
  let sessionGen = 0;
  let committingInFlight = false;
  let recognition = null;
  let restoredCommit = null;

  /**
   * Single reference to the most recently committed Math Ink chunk (local RAM only).
   * Drives post-commit 1-tap fix chips and honest Option-B Undo (`history.undo()` + restore ink).
   * @type {{
   *   id: string,
   *   strokes: Array<Array<[number, number]>>,
   *   content: string,
   *   displayLatex: string,
   *   chunkDisplay: string,
   *   alternatives: Array<{ raw: string, chipDisplay?: string, display: string, commit: string, logProb?: number }>,
   *   selectedIdx: number,
   *   bounds: { minX: number, minY: number, maxX: number, maxY: number },
   *   append: AppendTarget | null,
   *   canUncommitToInk: boolean,
   *   showQuickFix: boolean,
   * } | null}
   */
  let lastCommit = null;

  let currentChunkDisplay = '';
  let currentDisplayLatex = '';
  let currentCommitLatex = '';
  let currentAlternatives = [];
  let currentSelectedIdx = 0;

  let debounceTimer = null;
  let needsRecognize = false;
  let isActiveTool = false;
  let isLocalBoardOp = false;
  let nearCapNotified = false;
  let autoCommitEnabled = deps.autoCommit !== false;

  function makeDrawStroke(rawPoints, color = deps.getColor(), size = deps.getSize(), pressure = 0.5) {
    const id = makeId('ink');
    return {
      id,
      rawPoints: rawPoints.map(([x, y]) => [x, y]),
      drawItem: {
        id,
        type: 'stroke',
        color,
        size,
        points: rawPoints.map(([x, y]) => [x, y, pressure]),
        updatedAt: Date.now(),
        updatedBy: deps.getClientId(),
        deleted: false,
      },
    };
  }

  function getFreshLastCommit() {
    if (!lastCommit) return null;
    const item = deps.state.get(lastCommit.id);
    if (!item || item.deleted || item.type !== 'latex' || item.content !== lastCommit.content) {
      lastCommit = null;
      return null;
    }
    return lastCommit;
  }

  const nodeDrag = createNodeDragController({
    state: deps.state,
    latexOverlay: deps.latexOverlay,
    stageEl: deps.stageEl,
    getClientId: deps.getClientId,
    getViewportScale: () => deps.viewport.scale,
    onLocalOpStart: () => {
      isLocalBoardOp = true;
    },
    onLocalOpEnd: () => {
      isLocalBoardOp = false;
    },
    onCommitMove: (before, after) => {
      deps.onCommitMove?.(before, after);
      if (lastCommit) {
        // Clear quick-fix ref when the moved box IS lastCommit (prevents stale-bounds teleport)
        if (lastCommit.id === after.id) {
          lastCommit = null;
        } else {
          lastCommit.canUncommitToInk = false;
        }
        syncBar();
      }
    },
    visualFeedback: true,
  });

  function syncOverlay() {
    deps.latexOverlay.setContinuationId(
      mode.kind === 'drawing' && mode.append ? mode.append.targetId : null
    );
  }

  function syncCanvasGhostInk() {
    const items = sessionStrokes.map((s) => s.drawItem);
    if (activeStroke && activeStroke.shown) items.push(activeStroke.drawItem);
    deps.renderer.setLocalInkDraft(items.length > 0 ? items : null);
  }

  function syncBar() {
    const lc = getFreshLastCommit();
    if (mode.kind === 'idle') {
      const showQuickFix = Boolean(lc && lc.showQuickFix);
      strip.update({
        strokeCount: 0,
        canUndoClear: Boolean(lastCleared),
        canUncommit: Boolean(lc && lc.canUncommitToInk),
        hasQuickFix: showQuickFix,
        appendContext: null,
        recognizing: false,
        displayLatex: showQuickFix ? lc.displayLatex : '',
        alternatives: showQuickFix ? lc.alternatives : [],
        selectedIdx: showQuickFix ? lc.selectedIdx : 0,
        nearCap: false,
      });
      return;
    }

    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      canUncommit: false,
      hasQuickFix: false,
      appendContext: mode.append
        ? { prefix: mode.append.prefix, chunkDisplay: currentChunkDisplay, color: appendItem(mode.append)?.color }
        : null,
      recognizing: needsRecognize,
      displayLatex: currentDisplayLatex,
      alternatives: currentAlternatives,
      selectedIdx: currentSelectedIdx,
      nearCap: nearCapNotified,
    });
  }

  function computePlacementForLatex(content, inkBounds) {
    const naturalSize = deps.latexOverlay.measureNaturalSize(content, 'math');
    return computeCommittedPlacement({
      inkBounds,
      naturalSize,
      viewportScale: deps.viewport.scale,
    });
  }

  function appendItem(append) {
    const item = append && deps.state.get(append.targetId);
    return item && !item.deleted && item.type === 'latex' && item.mode !== 'mixed' &&
      item.content === append.prefix ? item : null;
  }

  // Read position and style at the time of each preview, edit or commit.
  function draftPlacement(content, bounds) {
    const append = mode.kind === 'drawing' && mode.append;
    if (!append) return { id: null, ...computePlacementForLatex(content, bounds), color: deps.getColor() };
    const item = appendItem(append);
    return item && { id: item.id, wx: item.x, wy: item.y, scale: item.scale || 1, color: item.color };
  }

  function broadcastLiveDraft() {
    const bounds = computeStrokesBounds(sessionStrokes.map((s) => s.rawPoints));
    if (!bounds || !currentDisplayLatex) {
      deps.onLatexDraft(null);
      return;
    }
    const placement = draftPlacement(currentDisplayLatex, bounds);
    if (!placement) return deps.onLatexDraft(null);
    const { wx, wy, scale, color } = placement;
    deps.onLatexDraft({ wx, wy, scale, color, latex: currentDisplayLatex });
  }

  // --- Recognition ---

  function applyRecognitionResult(res) {
    needsRecognize = false;
    const katex = deps.getKatex();
    const append = mode.kind === 'drawing' ? mode.append : null;
    const adapted = adaptRecognitionAlternatives({
      alternatives: res.alternatives || [],
      appendPrefix: append ? append.prefix : null,
      isValid: (s) => isValidKatex(katex, s),
    });

    currentChunkDisplay = adapted.chunkDisplay;
    currentDisplayLatex = adapted.displayLatex;
    currentCommitLatex = adapted.commitLatex;
    currentAlternatives = adapted.alternatives;
    currentSelectedIdx = 0;

    const nearCap = Boolean(res.maxPoints && res.pointCount >= res.maxPoints * 0.85);
    if (nearCap && !nearCapNotified) {
      nearCapNotified = true;
      deps.onToast('Equation getting long — tap ✓ to place & continue');
    } else if (!nearCap) {
      nearCapNotified = false;
    }

    syncBar();
    broadcastLiveDraft();
  }

  function invalidateDraft() {
    sessionGen++;
    restoredCommit = null;
    recognition = null;
    committingInFlight = false;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  function scheduleRecognition() {
    invalidateDraft();
    if (sessionStrokes.length === 0) {
      needsRecognize = false;
      nearCapNotified = false;
      currentChunkDisplay = '';
      currentDisplayLatex = '';
      currentCommitLatex = '';
      currentAlternatives = [];
      currentSelectedIdx = 0;
      mode = { kind: 'idle' };
      syncOverlay();
      deps.onLatexDraft(null);
      syncBar();
      return;
    }

    needsRecognize = true;
    syncBar();

    debounceTimer = setTimeout(recognizeCurrent, RECOGNIZE_DEBOUNCE_MS);
  }

  // Preview, explicit commit and tool exit share one request per stroke revision.
  function recognizeCurrent() {
    if (recognition) return recognition;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    const gen = sessionGen;
    const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
    recognition = recognizer.recognize(snapshot, 8).then((res) => {
      if (gen !== sessionGen || res.stale) return;
      applyRecognitionResult(res);
    }).catch((err) => {
      if (gen !== sessionGen) return;
      applyRecognitionResult({ alternatives: [] });
      deps.onToast(err?.message || 'Math recognition error');
    });
    return recognition;
  }

  // --- Commit, Quick-Fix Swap, Clear, & Honest Option-B Undo ---

  function saveEquation(payload) {
    isLocalBoardOp = true;
    try {
      return deps.onCommitLatex(payload);
    } finally {
      isLocalBoardOp = false;
    }
  }

  function persistCurrentSession(opts = {}) {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const rawStrokes = sessionStrokes.map((s) => s.rawPoints.map(([x, y]) => [x, y]));
    const inkBounds = computeStrokesBounds(rawStrokes);
    if (!content || !inkBounds || !isValidKatex(deps.getKatex(), content)) return null;

    const append = mode.kind === 'drawing' ? mode.append : null;
    const placement = draftPlacement(content, inkBounds);
    if (!placement) return null;
    const savedDisplay = currentDisplayLatex || content;
    const savedChunkDisplay = currentChunkDisplay || savedDisplay;
    const savedAlts = currentAlternatives.map((a) => ({ ...a }));
    const savedSelectedIdx = currentSelectedIdx;
    const savedActive = opts.keepActiveStroke ? activeStroke : null;

    const saved = saveEquation({ ...placement, content, mode: 'math' });

    if (!saved) return null;

    clearSession(false);
    if (savedActive) activeStroke = savedActive;

    deps.latexOverlay.flashCommitted(saved.id);
    lastCommit = {
      id: saved.id,
      strokes: rawStrokes,
      content: saved.content,
      displayLatex: savedDisplay,
      chunkDisplay: savedChunkDisplay,
      alternatives: savedAlts,
      selectedIdx: savedSelectedIdx,
      bounds: inkBounds,
      append,
      canUncommitToInk: true,
      showQuickFix: Boolean(opts.showQuickFix),
    };
    syncBar();
    return saved;
  }

  async function commitCurrent({ edit = false } = {}) {
    if (committingInFlight || sessionStrokes.length === 0) return false;
    const gen = sessionGen;
    if (needsRecognize) {
      committingInFlight = true;
      await recognizeCurrent();
      if (gen !== sessionGen) return false;
      committingInFlight = false;
    }
    // Pan keeps the strip visible and the draft live.
    if ((!isActiveTool && strip.isVisible()) || activeStroke) return false;
    if (edit && isActiveTool) return editRecognizedDraft(gen);
    const saved = persistCurrentSession({ showQuickFix: isActiveTool });
    if (!isActiveTool) {
      lastCommit = null;
      if (!saved) {
        clearSession(true);
        deps.onToast('Could not place math. Return to Math Ink and undo to restore it.');
      }
    } else if (!saved) {
      deps.onToast("Couldn't recognize valid math — keep drawing or clear");
    }
    return Boolean(saved);
  }

  function swapLastCommitAlternative(alt, idx) {
    const lc = getFreshLastCommit();
    if (!lc) {
      syncBar();
      return;
    }
    const item = deps.state.get(lc.id);
    if (!item || item.deleted || item.type !== 'latex') return;

    const placement = lc.append
      ? { wx: item.x, wy: item.y, scale: item.scale || 1 }
      : computePlacementForLatex(alt.commit, lc.bounds);

    const saved = saveEquation({
      id: lc.id,
      wx: placement.wx,
      wy: placement.wy,
      content: alt.commit,
      mode: 'math',
      color: item.color || deps.getColor(),
      scale: placement.scale,
    });
    if (saved) {
      lc.content = saved.content;
      lc.displayLatex = alt.display;
      lc.chunkDisplay = alt.chipDisplay || alt.display;
      lc.selectedIdx = idx;
      // Chip swap added its own history step, so Ctrl+Z now undoes the swap cleanly via HistoryManager
      lc.canUncommitToInk = false;
      deps.latexOverlay.flashCommitted(saved.id);
      syncBar();
    }
  }

  /**
   * Honest Option-B Undo:
   * - If drawing: pops the last ghost stroke.
   * - If cleared: restores the cleared ghost ink.
   * - If just committed: runs REAL `history.undo()` (so the committed equation disappears or
   *   reverts back to its pre-append prefix — zero double-vision!) AND restores the strokes as live ink.
   * - Otherwise: returns `false` so `Ctrl+Z` falls straight through to normal `HistoryManager.undo()`.
   */
  function undoLastInkStroke() {
    if (sessionStrokes.length > 0) {
      recognizer.cancel();
      sessionStrokes.pop();
      syncCanvasGhostInk();
      scheduleRecognition();
      return true;
    }

    if (lastCleared) {
      const restored = lastCleared;
      lastCleared = null;
      const appendValid = appendItem(restored.append);
      sessionStrokes = restored.strokes;
      mode = { kind: 'drawing', append: appendValid ? restored.append : null };
      syncOverlay();
      syncCanvasGhostInk();
      scheduleRecognition();
      deps.onToast('Restored cleared ink');
      return true;
    }

    const lc = getFreshLastCommit();
    if (lc && lc.canUncommitToInk && lc.strokes.length > 0) {
      lastCommit = null;
      isLocalBoardOp = true;
      const undone = deps.onUndoBoard();
      isLocalBoardOp = false;
      if (!undone) {
        syncBar();
        return false;
      }

      const appendValid = appendItem(lc.append);
      const strokeColor = appendValid?.color || deps.getColor();

      restoredCommit = lc;
      sessionStrokes = lc.strokes.map((pts) => makeDrawStroke(pts, strokeColor));
      mode = { kind: 'drawing', append: appendValid ? lc.append : null };
      currentDisplayLatex = lc.displayLatex;
      currentCommitLatex = lc.content;
      currentChunkDisplay = lc.chunkDisplay;
      currentAlternatives = lc.alternatives.map((a) => ({ ...a }));
      currentSelectedIdx = lc.selectedIdx;

      syncOverlay();
      syncCanvasGhostInk();
      syncBar();
      broadcastLiveDraft();
      deps.onToast('Uncommitted back to ink');
      return true;
    }

    return false;
  }

  /** @param {boolean} [allowUndo=false] */
  function clearSession(allowUndo = false) {
    invalidateDraft();
    recognizer.cancel();
    needsRecognize = false;
    nearCapNotified = false;

    if (allowUndo && sessionStrokes.length > 0) {
      lastCleared = {
        strokes: sessionStrokes.slice(),
        append: mode.kind === 'drawing' ? mode.append : null,
      };
    } else if (!allowUndo) {
      lastCleared = null;
    }

    sessionStrokes = [];
    activeStroke = null;
    tapStrokeId = null;
    currentChunkDisplay = '';
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    currentSelectedIdx = 0;
    mode = { kind: 'idle' };

    syncOverlay();
    syncCanvasGhostInk();
    deps.onLatexDraft(null);
    syncBar();

    if (!isActiveTool) {
      strip.hide();
    }
  }

  function finishAndHide() {
    nodeDrag.cancel();
    activeStroke = null;
    strip.hide();
    lastCommit = null;
    if (sessionStrokes.length) void commitCurrent();
    else clearSession(false);
  }

  function openInEditor() {
    if (sessionStrokes.length === 0) {
      const lc = getFreshLastCommit();
      if (!lc) return;
      const item = deps.state.get(lc.id);
      if (!item || item.deleted || item.type !== 'latex') return;
      lastCommit = null;
      syncBar();
      deps.onOpenLatexEditor({
        id: item.id,
        wx: item.x,
        wy: item.y,
        content: item.content,
        mode: item.mode || 'math',
        color: item.color || deps.getColor(),
      });
      return;
    }

    return commitCurrent({ edit: true });
  }

  function editRecognizedDraft(gen) {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeStrokesBounds(sessionStrokes.map((s) => s.rawPoints));
    if (!content || !bounds) {
      deps.onToast("Couldn't recognize valid math — keep drawing or clear");
      return false;
    }
    const initial = draftPlacement(content, bounds);
    if (!initial) return false;

    // Edit a draft, never the original item directly. Cancel or blank input keeps the ink.
    deps.onOpenLatexEditor({ ...initial, id: null, content, mode: 'math' }, (edited) => {
      if (sessionGen !== gen) {
        deps.onToast('Equation changed while editing. Please review the ink.');
        return;
      }
      const latest = initial.id ? draftPlacement(content, bounds) : initial;
      if (!latest) return;
      const color = edited.color === initial.color ? latest.color : edited.color;
      const saved = saveEquation({ ...latest, content: edited.content, mode: edited.mode, color });
      if (saved) {
        lastCommit = null;
        clearSession(false);
      }
    });
    return true;
  }

  function resetForRoom() {
    nodeDrag.cancel();
    lastCommit = null;
    clearSession(false);
    if (!isActiveTool) {
      strip.hide();
    }
  }

  /**
   * Called by `ToolRegistry` before opening `LatexEditorUI` on double-tap/dblclick
   * so tap #1 never leaves a stray dot stroke or dangling append halo.
   */
  function cancelTapDot() {
    nodeDrag.cancel();
    const firstTap = tapStrokeId;
    tapStrokeId = null;
    if (activeStroke?.activatedAppend) {
      clearSession(false);
      return;
    }
    activeStroke = null;
    const last = sessionStrokes[sessionStrokes.length - 1];
    if (firstTap && last?.id === firstTap) {
      const b = computeStrokesBounds([last.rawPoints]);
      const dotTol = 10 / Math.max(0.15, deps.viewport.scale);
      if (b && b.w <= dotTol && b.h <= dotTol) {
        sessionStrokes.pop();
        if (sessionStrokes.length === 0) {
          clearSession(false);
          return;
        }
        syncCanvasGhostInk();
        scheduleRecognition();
        return;
      }
    }
    syncCanvasGhostInk();
  }

  /**
   * Single shared transition helper when a stroke begins (called once from move or up).
   * @param {any} stroke
   */
  function beginStroke(stroke) {
    if (stroke.startsNewLine) {
      stroke.startsNewLine = false;
      persistCurrentSession({ keepActiveStroke: true, showQuickFix: false });
      // Fall through to idle -> drawing so right-edge append attaches when jumping to another box
    }

    if (mode.kind === 'idle') {
      if (lastCommit) lastCommit.showQuickFix = false;
      if (stroke.appendTarget) {
        const item = deps.state.get(stroke.appendTarget.id);
        stroke.appendTarget = null;
        if (item && !item.deleted && item.type === 'latex' && item.mode !== 'mixed') {
          mode = {
            kind: 'drawing',
            append: { targetId: item.id, prefix: item.content },
          };
          stroke.activatedAppend = true;
          syncOverlay();
          syncBar();
          return;
        }
      }
      mode = { kind: 'drawing', append: null };
      syncOverlay();
      syncBar();
      return;
    }

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  // --- UI & Recognizer Wiring ---

  const strip = new MathInkStripUI(deps.stripRootEl, {
    viewport: deps.viewport,
    onResetView: deps.onResetView,
    getTheme: deps.getTheme,
    getColor: deps.getColor,
    getKatex: deps.getKatex,
    autoCommit: autoCommitEnabled,
    onToggleAutoCommit(next) {
      autoCommitEnabled = next;
      deps.onAutoCommitChange?.(next);
      deps.onToast(next ? 'Auto-place ON (new line places automatically)' : 'Auto-place OFF (tap ✓ to place)');
    },
    onSelectAlternative(alt, idx) {
      if (committingInFlight) return;
      if (mode.kind === 'idle') {
        swapLastCommitAlternative(alt, idx);
        return;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      needsRecognize = false;
      recognizer.cancel();
      currentSelectedIdx = idx;
      currentChunkDisplay = alt.chipDisplay || alt.display;
      currentDisplayLatex = alt.display;
      currentCommitLatex = alt.commit;
      // Lock/commit the chosen chip immediately so subsequent strokes append cleanly
      // without the recognizer re-evaluating and clobbering the user's choice.
      const committed = persistCurrentSession({ keepActiveStroke: false, showQuickFix: true });
      if (!committed) {
        syncBar();
        broadcastLiveDraft();
      }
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
    modelId: deps.modelId,
    onStatus(info) {
      strip.setModelStatus(info);
    },
  });

  // Prevent zombie bar/ghost-ink when switching `mathink -> pan -> pen`
  deps.bus.on('tool:change', ({ toolId }) => {
    if (toolId === 'mathink' || toolId === 'pan') return;
    if (!strip.isVisible()) return;
    finishAndHide();
  });

  // Keep `lastCommit` & in-flight appends consistent with Undo/Redo, raw edits, and remote peers
  deps.bus.on('state:change', ({ source, items }) => {
    if (isLocalBoardOp || !items || items.length === 0) return;
    let shouldRefresh = false;

    for (const it of items) {
      if (!it) continue;

      // Keyboard and toolbar Redo both restore the exact item via local history.
      if (restoredCommit && source === 'local' && !it.deleted &&
          it.id === restoredCommit.id && it.content === restoredCommit.content) {
        lastCommit = restoredCommit;
        clearSession(false);
        return;
      }

      if (lastCommit && (source === 'local' || it.id === lastCommit.id)) {
        lastCommit = null;
        shouldRefresh = true;
      }

      if (mode.kind === 'drawing' && mode.append && it.id === mode.append.targetId) {
        if (!appendItem(mode.append)) {
          mode = { kind: 'drawing', append: null };
          syncOverlay();
          if (sessionStrokes.length > 0) {
            deps.onToast('Equation modified externally — saving as new');
            scheduleRecognition();
            if (!strip.isVisible()) void commitCurrent();
          }
        } else if (sessionStrokes.length) {
          broadcastLiveDraft();
        }
        shouldRefresh = true;
      }
    }

    if (shouldRefresh && strip.isVisible()) {
      syncBar();
    }
  });

  // --- Tool Interface ---

  return {
    id: 'mathink',
    label: 'Math Ink',
    cursor: 'crosshair',
    shortcut: 'M',

    onActivate() {
      isActiveTool = true;
      recognizer.preload();
      strip.show();
      syncBar();
    },

    onDeactivate(nextToolId) {
      isActiveTool = false;
      nodeDrag.cancel();
      activeStroke = null;
      if (nextToolId === 'pan' && sessionStrokes.length > 0) {
        syncCanvasGhostInk();
        return;
      }
      finishAndHide();
    },

    onPointerDown(ev) {
      lastCleared = null;
      nodeDrag.cancel();

      if (!isActiveTool) {
        isActiveTool = true;
        recognizer.preload();
        strip.show();
      }

      const pt = /** @type {[number, number]} */ ([round2(ev.wx), round2(ev.wy)]);
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);

      const startsNewLine =
        autoCommitEnabled &&
        mode.kind === 'drawing' &&
        !debounceTimer &&
        !needsRecognize &&
        sessionStrokes.length > 0 &&
        Boolean((currentCommitLatex || currentDisplayLatex).trim()) &&
        shouldAutoCommitNewStroke(pt, existingRaw, deps.viewport.scale);

      let appendTarget = null;
      if (mode.kind === 'idle' || startsNewLine) {
        const excludeId = startsNewLine && mode.kind === 'drawing' ? mode.append?.targetId : null;
        const candidates = deps.latexOverlay
          .getAllLatexBounds()
          .filter((c) => c.id !== excludeId && c.item.mode !== 'mixed')
          .map((c) => ({
            id: c.id,
            bounds: c.bounds,
            scale: c.item.scale || 1,
          }));
        appendTarget = findContinuationTarget(pt, candidates, deps.viewport.scale);
      }

      const isTouchLike = ev.originalEvent?.pointerType !== 'mouse';
      const baseStroke = makeDrawStroke([pt], deps.getColor(), deps.getSize(), round2(ev.pressure));
      // An ignored tap must never remove a previous stroke, such as a decimal point.
      tapStrokeId = ev.latexId ? baseStroke.id : null;
      activeStroke = {
        ...baseStroke,
        startSx: ev.sx,
        startSy: ev.sy,
        showThresholdPx: ev.latexId ? (isTouchLike ? 8 : 6) : 2.5,
        shown: false,
        began: false,
        startsNewLine,
        appendTarget,
        activatedAppend: false,
      };

      // Arm fast press-and-hold move on a committed equation box when idle
      if (mode.kind === 'idle' && sessionStrokes.length === 0 && ev.latexId) {
        nodeDrag.armHold({
          latexId: ev.latexId,
          wx: ev.wx,
          wy: ev.wy,
          delayMs: isTouchLike ? HOLD_MOVE_TOUCH_MS : HOLD_MOVE_MOUSE_MS,
          canStart: () => Boolean(activeStroke && !activeStroke.shown && mode.kind === 'idle' && sessionStrokes.length === 0),
          onActivate: () => {
            activeStroke = null;
          },
        });
      }
    },

    onPointerMove(ev) {
      if (nodeDrag.move(ev.wx, ev.wy, 2)) return;

      if (!activeStroke) return;
      if (!activeStroke.shown) {
        const threshold = activeStroke.showThresholdPx || 2.5;
        if (Math.hypot(ev.sx - activeStroke.startSx, ev.sy - activeStroke.startSy) >= threshold) {
          nodeDrag.clearHold();
          activeStroke.shown = true;
          activeStroke.began = true;
          beginStroke(activeStroke);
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
      nodeDrag.clearHold();
      if (nodeDrag.commit()) return;
      if (!activeStroke) return;
      const finished = activeStroke;
      activeStroke = null;

      // Ignore standalone taps when idle or far outside current equation (prevents stray dots & double-tap leaks)
      if (!finished.shown && (sessionStrokes.length === 0 || finished.startsNewLine)) {
        return;
      }

      if (!finished.began) {
        finished.began = true;
        beginStroke(finished);
      }
      finished.shown = true;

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

    onCancel() {
      if (nodeDrag.cancel()) return;
      if (!activeStroke) return;
      const wasShown = activeStroke.shown;
      const startedAppend = activeStroke.activatedAppend;
      activeStroke = null;
      if (startedAppend) {
        clearSession(false);
        return;
      }
      if (wasShown) {
        syncCanvasGhostInk();
      }
      if (needsRecognize && !debounceTimer && sessionStrokes.length > 0) {
        scheduleRecognition();
      }
    },

    hasActiveInk() {
      return sessionStrokes.length > 0;
    },

    getModelId() {
      return recognizer.getModelId();
    },

    getModelStatus() {
      return {
        state: recognizer.status,
        progress: recognizer.progress,
        modelId: recognizer.getModelId(),
      };
    },

    /**
     * Switch the selected Math Ink model lazily.
     * When Math Ink is inactive, updates the preference with 0 bytes loaded.
     * @param {string} nextModelId
     * @returns {boolean}
     */
    setModel(nextModelId) {
      const changed = recognizer.setModel(nextModelId, { preload: isActiveTool });
      if (changed && isActiveTool && sessionStrokes.length > 0) {
        scheduleRecognition();
      }
      return changed;
    },

    cancelTapDot,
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
