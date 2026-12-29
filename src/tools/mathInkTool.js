import { MathInkRecognizer } from '../ink/recognizer.js?v=12';
import { MathInkStripUI } from '../ink/liveStrip.js?v=12';
import {
  computeStrokesBounds,
  computeCommittedPlacement,
  detectScribbleErase,
  findContinuationTarget,
  shouldAutoCommitNewStroke,
} from '../ink/geometry.js?v=11';
import { filterValidAlternatives, joinContinuationLatex } from '../ink/mathAst.js?v=12';
import { isValidKatex } from '../model/latex.js?v=12';
import { cloneItem } from '../core/state.js';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;
const HOLD_MOVE_MS = 300;
const DRAG_SYNC_THROTTLE_MS = 75;
const TOUCH_HINT_KEY = 'nanoboard.mathink.hintShown';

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
 *   stripRootEl: HTMLElement,
 *   viewport: import('../core/viewport.js').Viewport,
 *   renderer: import('../renderer/canvasRenderer.js').CanvasRenderer,
 *   latexOverlay: import('../renderer/latexOverlay.js').LatexOverlay,
 *   getTheme: () => import('../model/types.js').ThemeMode,
 *   getColor: () => import('../model/types.js').PaletteKey,
 *   getSize: () => import('../model/types.js').StrokeSize,
 *   getKatex: () => any,
 *   getClientId: () => string,
 *   autoCommit?: boolean,
 *   onAutoCommitChange?: (enabled: boolean) => void,
 *   onUndoBoard: () => boolean,
 *   onPushHistory?: (before: Array<import('../model/types.js').BoardItem | null>, after: Array<import('../model/types.js').BoardItem | null>) => void,
 *   onCommitLatex: (payload: {
 *     id: string | null,
 *     wx?: number,
 *     wy?: number,
 *     content: string,
 *     mode: 'math',
 *     color: import('../model/types.js').PaletteKey,
 *     scale?: number,
 *   }) => import('../model/types.js').LatexItem | null,
 *   onOpenLatexEditor: (payload: { id: string | null, wx: number, wy: number, content: string, mode: 'math', color: import('../model/types.js').PaletteKey }) => void,
 *   onLatexDraft: (draft: { wx: number, wy: number, latex: string, color: string, scale?: number } | null) => void,
 *   onToast: (msg: string) => void,
 * }} deps
 */
export function createMathInkTool(deps) {
  /**
   * @typedef {{
   *   targetId: string,
   *   prefix: string,
   *   expectedContent: string,
   *   anchor: { x: number, y: number, scale: number },
   *   color: import('../model/types.js').PaletteKey,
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
  /** @type {ReturnType<typeof setTimeout> | null} */
  let holdTimer = null;
  /**
   * Transient press-and-hold move gesture on a committed LaTeX box (never a persistent mode).
   * @type {{
   *   id: string,
   *   startItem: import('../model/types.js').LatexItem,
   *   latestItem: import('../model/types.js').LatexItem,
   *   startWx: number,
   *   startWy: number,
   *   lastSyncAt: number,
   *   moved: boolean,
   * } | null}
   */
  let draggingNode = null;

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
  let touchHintShown = false;

  try {
    touchHintShown = Boolean(window.sessionStorage?.getItem(TOUCH_HINT_KEY));
  } catch {
    touchHintShown = false;
  }

  function makeDrawStroke(rawPoints, color = deps.getColor(), size = deps.getSize()) {
    const id = makeId('ink');
    return {
      id,
      rawPoints: rawPoints.map(([x, y]) => [x, y]),
      drawItem: {
        id,
        type: 'stroke',
        color,
        size,
        points: rawPoints.map(([x, y]) => [x, y, 0.5]),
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

  function clearHoldTimer() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  }

  function startHoldDrag(latexId, wx, wy) {
    if (mode.kind !== 'idle' || sessionStrokes.length > 0 || draggingNode) return;
    const item = deps.state.get(latexId);
    if (!item || item.deleted || item.type !== 'latex') return;
    activeStroke = null;
    draggingNode = {
      id: item.id,
      startItem: /** @type {import('../model/types.js').LatexItem} */ (cloneItem(item)),
      latestItem: /** @type {import('../model/types.js').LatexItem} */ (cloneItem(item)),
      startWx: wx,
      startWy: wy,
      lastSyncAt: 0,
      moved: false,
    };
    deps.latexOverlay.setDraggingId(item.id);
    document.body.classList.add('math-ink-dragging');
    try {
      navigator.vibrate?.(12);
    } catch {
      // Ignore vibration errors on unsupported browsers
    }
  }

  function finishHoldDrag(commit) {
    if (!draggingNode) return;
    const d = draggingNode;
    draggingNode = null;
    deps.latexOverlay.setDraggingId(null);
    document.body.classList.remove('math-ink-dragging');

    if (commit && d.moved) {
      isLocalBoardOp = true;
      const finalSaved = deps.state.upsertLocal(d.latestItem, deps.getClientId());
      isLocalBoardOp = false;
      deps.onPushHistory?.([d.startItem], [finalSaved]);
      if (lastCommit) {
        lastCommit.canUncommitToInk = false;
        syncBar();
      }
    } else if (!commit && d.moved) {
      isLocalBoardOp = true;
      deps.state.upsertLocal(d.startItem, deps.getClientId());
      isLocalBoardOp = false;
      deps.latexOverlay.applyPreview(d.id, { x: d.startItem.x, y: d.startItem.y });
    }
  }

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
        ? { prefix: mode.append.prefix, chunkDisplay: currentChunkDisplay }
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

  function broadcastLiveDraft() {
    const bounds = computeStrokesBounds(sessionStrokes.map((s) => s.rawPoints));
    if (!bounds || !currentDisplayLatex) {
      deps.onLatexDraft(null);
      return;
    }
    const placement =
      mode.kind === 'drawing' && mode.append
        ? { wx: mode.append.anchor.x, wy: mode.append.anchor.y, scale: mode.append.anchor.scale }
        : computePlacementForLatex(currentDisplayLatex, bounds);
    deps.onLatexDraft({
      wx: placement.wx,
      wy: placement.wy,
      scale: placement.scale,
      latex: currentDisplayLatex,
      color: mode.kind === 'drawing' && mode.append ? mode.append.color : deps.getColor(),
    });
  }

  // --- Recognition ---

  function applyRecognitionResult(res) {
    needsRecognize = false;
    const katex = deps.getKatex();
    const isOk = (s) => isValidKatex(katex, s);
    const validChunks = filterValidAlternatives(res.alternatives || [], isOk);
    const append = mode.kind === 'drawing' ? mode.append : null;

    if (append) {
      const joinedAlts = validChunks
        .map((a) => ({
          raw: a.raw,
          chipDisplay: a.display,
          display: joinContinuationLatex(append.prefix, a.display),
          commit: joinContinuationLatex(append.prefix, a.commit),
          logProb: a.logProb,
        }))
        .filter((a) => isOk(a.display) && isOk(a.commit));

      const top = joinedAlts[0] || null;
      currentChunkDisplay = top ? top.chipDisplay : '';
      currentDisplayLatex = top ? top.display : '';
      currentCommitLatex = top ? top.commit : '';
      currentAlternatives = joinedAlts;
    } else {
      const validAlts = validChunks.map((a) => ({ ...a, chipDisplay: a.display }));
      const top = validAlts[0] || null;
      currentChunkDisplay = top ? top.display : '';
      currentDisplayLatex = top ? top.display : '';
      currentCommitLatex = top ? top.commit : '';
      currentAlternatives = validAlts;
    }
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

  function scheduleRecognition() {
    if (debounceTimer) clearTimeout(debounceTimer);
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

    const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      try {
        const res = await recognizer.recognize(snapshot, 8);
        if (res.stale || sessionStrokes.length === 0) return;
        applyRecognitionResult(res);
      } catch (err) {
        needsRecognize = false;
        syncBar();
        deps.onToast(err?.message || 'Math recognition error');
      }
    }, RECOGNIZE_DEBOUNCE_MS);
  }

  // --- Commit, Quick-Fix Swap, Clear, & Honest Option-B Undo ---

  function persistCurrentSession(opts = {}) {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const rawStrokes = sessionStrokes.map((s) => s.rawPoints.map(([x, y]) => [x, y]));
    const inkBounds = computeStrokesBounds(rawStrokes);
    if (!content || !inkBounds || !isValidKatex(deps.getKatex(), content)) return null;

    const append = mode.kind === 'drawing' ? mode.append : null;
    const targetId = append ? append.targetId : null;
    const placement = append
      ? { wx: append.anchor.x, wy: append.anchor.y, scale: append.anchor.scale }
      : computePlacementForLatex(content, inkBounds);

    const color = append ? append.color : deps.getColor();
    const savedDisplay = currentDisplayLatex || content;
    const savedChunkDisplay = currentChunkDisplay || savedDisplay;
    const savedAlts = currentAlternatives.map((a) => ({ ...a }));
    const savedSelectedIdx = currentSelectedIdx;
    const savedActive = opts.keepActiveStroke ? activeStroke : null;

    clearSession(false);
    if (savedActive) activeStroke = savedActive;

    isLocalBoardOp = true;
    const saved = deps.onCommitLatex({
      id: targetId,
      wx: placement.wx,
      wy: placement.wy,
      content,
      mode: 'math',
      color,
      scale: placement.scale,
    });
    isLocalBoardOp = false;

    if (!saved) return null;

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
      append: append ? { ...append, anchor: { ...append.anchor } } : null,
      canUncommitToInk: true,
      showQuickFix: Boolean(opts.showQuickFix),
    };
    syncBar();
    return saved;
  }

  async function commitCurrent() {
    if (sessionStrokes.length === 0) return false;
    if (debounceTimer || needsRecognize) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      const snapshot = sessionStrokes.map((s) => s.rawPoints.slice());
      try {
        const res = await recognizer.recognize(snapshot, 8);
        if (!res.stale && sessionStrokes.length > 0) {
          applyRecognitionResult(res);
        }
      } catch {
        // Fall through to best available recognition
      }
    }
    const committed = Boolean(persistCurrentSession({ keepActiveStroke: false, showQuickFix: true }));
    if (!committed && sessionStrokes.length > 0) {
      deps.onToast("Couldn't recognize valid math — keep drawing or clear");
    }
    return committed;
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

    isLocalBoardOp = true;
    const saved = deps.onCommitLatex({
      id: lc.id,
      wx: placement.wx,
      wy: placement.wy,
      content: alt.commit,
      mode: 'math',
      color: item.color || deps.getColor(),
      scale: placement.scale,
    });
    isLocalBoardOp = false;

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
      const appendValid =
        restored.append &&
        deps.state.get(restored.append.targetId)?.content === restored.append.expectedContent;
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

      const appendValid =
        lc.append &&
        deps.state.get(lc.append.targetId) &&
        !deps.state.get(lc.append.targetId).deleted;
      const strokeColor = appendValid ? lc.append.color : deps.getColor();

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
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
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
    clearHoldTimer();
    finishHoldDrag(false);
    activeStroke = null;
    if (sessionStrokes.length > 0 && (currentCommitLatex || currentDisplayLatex).trim()) {
      persistCurrentSession({ keepActiveStroke: false, showQuickFix: false });
    } else {
      clearSession(false);
    }
    lastCommit = null;
    strip.hide();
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

    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeStrokesBounds(sessionStrokes.map((s) => s.rawPoints));
    if (!bounds) return;
    const append = mode.kind === 'drawing' ? mode.append : null;
    const targetId = append ? append.targetId : null;
    const wx = append ? append.anchor.x : bounds.minX;
    const wy = append ? append.anchor.y : bounds.minY;
    const color = append ? append.color : deps.getColor();
    clearSession(false);
    deps.onOpenLatexEditor({ id: targetId, wx, wy, content, mode: 'math', color });
  }

  function resetForRoom() {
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
    clearHoldTimer();
    finishHoldDrag(false);
    if (activeStroke?.activatedAppend) {
      clearSession(false);
      return;
    }
    activeStroke = null;
    if (sessionStrokes.length > 0) {
      const last = sessionStrokes[sessionStrokes.length - 1];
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
        if (item && !item.deleted && item.type === 'latex') {
          mode = {
            kind: 'drawing',
            append: {
              targetId: item.id,
              prefix: item.content,
              expectedContent: item.content,
              anchor: { x: item.x, y: item.y, scale: item.scale || 1 },
              color: item.color || deps.getColor(),
            },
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
      syncBar();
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

  // Prevent zombie bar/ghost-ink when switching `mathink -> pan -> pen`
  deps.bus.on('tool:change', ({ toolId }) => {
    if (toolId === 'mathink' || toolId === 'pan') return;
    if (!strip.isVisible() && sessionStrokes.length === 0 && !lastCommit) return;
    finishAndHide();
  });

  // Keep `lastCommit` & in-flight appends consistent with Undo/Redo, raw edits, and remote peers
  deps.bus.on('state:change', ({ source, items }) => {
    if (isLocalBoardOp || !items || items.length === 0) return;
    let shouldRefresh = false;

    for (const it of items) {
      if (!it) continue;

      if (lastCommit && (source === 'local' || it.id === lastCommit.id)) {
        lastCommit = null;
        shouldRefresh = true;
      }

      if (mode.kind === 'drawing' && mode.append && it.id === mode.append.targetId) {
        if (it.deleted || it.content !== mode.append.expectedContent) {
          mode = { kind: 'drawing', append: null };
          syncOverlay();
          if (sessionStrokes.length > 0) {
            deps.onToast('Equation modified externally — saving as new');
            scheduleRecognition();
          }
          shouldRefresh = true;
        }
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
      clearHoldTimer();
      finishHoldDrag(false);
      activeStroke = null;
      if (nextToolId === 'pan' && sessionStrokes.length > 0) {
        syncCanvasGhostInk();
        return;
      }
      finishAndHide();
    },

    onPointerDown(ev) {
      lastCleared = null;
      clearHoldTimer();
      finishHoldDrag(false);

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
        deps.onToast('Draw at right edge to continue · Hold box to move · Double-tap to edit');
      }

      const id = makeId('ink');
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
          .filter((c) => c.id !== excludeId)
          .map((c) => ({
            id: c.id,
            bounds: c.bounds,
            scale: c.item.scale || 1,
          }));
        appendTarget = findContinuationTarget(pt, candidates, deps.viewport.scale);
      }

      const isTouchLike = ev.originalEvent?.pointerType !== 'mouse';
      activeStroke = {
        id,
        rawPoints: [pt],
        startSx: ev.sx,
        startSy: ev.sy,
        showThresholdPx: ev.latexId ? (isTouchLike ? 8 : 6) : 2.5,
        shown: false,
        began: false,
        startsNewLine,
        appendTarget,
        activatedAppend: false,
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

      // Arm press-and-hold move on a committed equation box when idle
      if (mode.kind === 'idle' && sessionStrokes.length === 0 && ev.latexId) {
        const holdId = ev.latexId;
        const holdWx = ev.wx;
        const holdWy = ev.wy;
        holdTimer = setTimeout(() => {
          holdTimer = null;
          if (!activeStroke || activeStroke.shown) return;
          startHoldDrag(holdId, holdWx, holdWy);
        }, HOLD_MOVE_MS);
      }
    },

    onPointerMove(ev) {
      if (draggingNode) {
        const dx = ev.wx - draggingNode.startWx;
        const dy = ev.wy - draggingNode.startWy;
        if (!draggingNode.moved && Math.hypot(dx, dy) * deps.viewport.scale < 2) return;
        draggingNode.moved = true;

        const nx = round2(draggingNode.startItem.x + dx);
        const ny = round2(draggingNode.startItem.y + dy);
        deps.latexOverlay.applyPreview(draggingNode.id, { x: nx, y: ny });
        draggingNode.latestItem = { ...draggingNode.startItem, x: nx, y: ny };

        const now = Date.now();
        if (now - draggingNode.lastSyncAt >= DRAG_SYNC_THROTTLE_MS) {
          draggingNode.lastSyncAt = now;
          isLocalBoardOp = true;
          deps.state.upsertLocal(draggingNode.latestItem, deps.getClientId());
          isLocalBoardOp = false;
        }
        return;
      }

      if (!activeStroke) return;
      if (!activeStroke.shown) {
        const threshold = activeStroke.showThresholdPx || 2.5;
        if (Math.hypot(ev.sx - activeStroke.startSx, ev.sy - activeStroke.startSy) >= threshold) {
          clearHoldTimer();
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
      clearHoldTimer();
      if (draggingNode) {
        finishHoldDrag(true);
        return;
      }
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
      clearHoldTimer();
      if (draggingNode) {
        finishHoldDrag(false);
        return;
      }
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
