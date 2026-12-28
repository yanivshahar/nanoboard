import { MathInkRecognizer } from '../ink/recognizer.js?v=8';
import { MathInkStripUI } from '../ink/liveStrip.js?v=8';
import {
  computeStrokesBounds,
  computeCommittedPlacement,
  detectScribbleErase,
  findContinuationTarget,
  pickTokenIndexForTap,
  shouldAutoCommitNewStroke,
  transformCachedStrokes,
} from '../ink/geometry.js?v=8';
import {
  applyTokenQuickAction,
  joinSpliceLatex,
  tokenizeLatexTopLevel,
} from '../ink/mathAst.js?v=8';
import { InkSessionCache } from '../ink/sessionCache.js?v=8';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;
const TOUCH_HINT_KEY = 'nanoboard.mathink.hintShown';

/**
 * Live streaming Math Ink tool (`M`).
 * See `docs/math-ink-features.md` for the full feature registry, module boundaries, and invariants.
 *
 * Explicit 5-state machine (`mode.kind`):
 * - `idle`       : ready to draw a new equation, append right-edge, or tap an equation to patch
 * - `drawing`    : live standalone ghost-ink session (auto-commits on new line when `Auto` ON)
 * - `inspecting` : modular Token Inspect strip for a tapped committed equation (1-tap patch/rewrite/insert/delete)
 * - `splicing`   : unified `{ targetId, prefix, suffix }` handwriting splice (append, replace token, or insert midway)
 * - `quickfix`   : post-commit state keeping chunk-only fix chips, Undo-last-chunk, and raw Edit 1 tap away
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
   * @type {
   *   | { kind: 'idle' }
   *   | { kind: 'drawing' }
   *   | { kind: 'quickfix', targetId: string }
   *   | { kind: 'inspecting', targetId: string, tokens: Array<{ text: string, start: number, end: number }>, selectedIdx: number }
   *   | {
   *       kind: 'splicing',
   *       targetId: string,
   *       origin: 'append' | 'replace' | 'insert-before' | 'insert-after' | 'reopen',
   *       prefix: string,
   *       suffix: string,
   *       expectedContent: string,
   *       anchor: { x: number, y: number, scale: number },
   *       color: import('../model/types.js').PaletteKey,
   *       hideTarget: boolean,
   *       hint: string,
   *     }
   * }
   */
  let mode = { kind: 'idle' };

  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let sessionStrokes = [];
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let lastClearedStrokes = [];
  /** @type {any} */
  let activeStroke = null;

  let currentChunkDisplay = '';
  let currentDisplayLatex = '';
  let currentCommitLatex = '';
  let currentAlternatives = [];
  let currentSelectedIdx = 0;
  let lastPointCount = 0;

  let debounceTimer = null;
  let needsRecognize = false;
  let isActiveTool = false;
  let isCommittingLocal = false;
  let nearCapNotified = false;
  let autoCommitEnabled = deps.autoCommit !== false;
  let touchHintShown = false;

  const sessionCache = new InkSessionCache(20);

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

  function getFreshLastCommitted() {
    const last = sessionCache.getLastCommitted();
    if (!last) return null;
    const item = deps.state.get(last.id);
    return sessionCache.isFreshForItem(last, item) ? last : null;
  }

  function syncOverlayForMode() {
    if (mode.kind === 'inspecting') {
      deps.latexOverlay.setHiddenId(null);
      deps.latexOverlay.setContinuationId(mode.targetId);
    } else if (mode.kind === 'splicing') {
      if (mode.hideTarget) {
        deps.latexOverlay.setContinuationId(null);
        deps.latexOverlay.setHiddenId(mode.targetId);
      } else {
        deps.latexOverlay.setHiddenId(null);
        deps.latexOverlay.setContinuationId(mode.targetId);
      }
    } else {
      deps.latexOverlay.setHiddenId(null);
      deps.latexOverlay.setContinuationId(null);
    }
  }

  function syncCanvasGhostInk() {
    const items = sessionStrokes.map((s) => s.drawItem);
    if (activeStroke && activeStroke.shown) items.push(activeStroke.drawItem);
    deps.renderer.setLocalInkDraft(items.length > 0 ? items : null);
  }

  function syncBar() {
    const lastFresh = getFreshLastCommitted();
    const canReopenLast = Boolean(lastFresh && lastFresh.strokes.length > 0);

    if (mode.kind === 'inspecting') {
      strip.update({
        strokeCount: 0,
        canUndoClear: false,
        canReopenLast: false,
        quickFixMode: false,
        spliceContext: null,
        inspectState: { tokens: mode.tokens, selectedIdx: mode.selectedIdx },
        recognizing: false,
        displayLatex: '',
        alternatives: [],
        selectedIdx: 0,
        nearCap: false,
      });
      return;
    }

    if (mode.kind === 'quickfix') {
      const entry = sessionCache.get(mode.targetId);
      const item = deps.state.get(mode.targetId);
      if (entry && sessionCache.isFreshForItem(entry, item)) {
        strip.update({
          strokeCount: 0,
          canUndoClear: lastClearedStrokes.length > 0,
          canReopenLast,
          quickFixMode: true,
          spliceContext: null,
          inspectState: null,
          recognizing: false,
          displayLatex: entry.displayLatex,
          alternatives: entry.alternatives,
          selectedIdx: entry.selectedIdx,
          nearCap: false,
        });
        return;
      }
      mode = { kind: 'idle' };
    }

    if (mode.kind === 'splicing') {
      strip.update({
        strokeCount: sessionStrokes.length,
        canUndoClear: false,
        canReopenLast: false,
        quickFixMode: false,
        spliceContext: !mode.hideTarget
          ? {
              prefix: mode.prefix,
              suffix: mode.suffix,
              chunkDisplay: currentChunkDisplay,
              hint: mode.hint,
            }
          : null,
        inspectState: null,
        recognizing: needsRecognize,
        displayLatex: currentDisplayLatex,
        alternatives: currentAlternatives,
        selectedIdx: currentSelectedIdx,
      });
      return;
    }

    // `idle` or `drawing`
    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: lastClearedStrokes.length > 0,
      canReopenLast: sessionStrokes.length === 0 && canReopenLast,
      quickFixMode: false,
      spliceContext: null,
      inspectState: null,
      recognizing: needsRecognize,
      displayLatex: currentDisplayLatex,
      alternatives: currentAlternatives,
      selectedIdx: currentSelectedIdx,
      nearCap: sessionStrokes.length > 0 ? nearCapNotified : false,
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
      mode.kind === 'splicing' && !mode.hideTarget
        ? { wx: mode.anchor.x, wy: mode.anchor.y, scale: mode.anchor.scale }
        : computePlacementForLatex(currentDisplayLatex, bounds);
    deps.onLatexDraft({
      wx: placement.wx,
      wy: placement.wy,
      scale: placement.scale,
      latex: currentDisplayLatex,
      color: mode.kind === 'splicing' ? mode.color : deps.getColor(),
    });
  }

  // --- Token Inspect & Modular Patching ---

  function enterInspectMode(id, tapWx = null) {
    const item = deps.state.get(id);
    if (!item || item.deleted || item.type !== 'latex') return false;
    const tokens = tokenizeLatexTopLevel(item.content);
    if (tokens.length === 0) {
      deps.onOpenLatexEditor({
        id: item.id,
        wx: item.x,
        wy: item.y,
        content: item.content,
        mode: item.mode || 'math',
        color: item.color || deps.getColor(),
      });
      return true;
    }

    const bounds = deps.latexOverlay.getLatexNodeWorldBounds(id);
    const selectedIdx =
      typeof tapWx === 'number' && bounds
        ? pickTokenIndexForTap(tapWx, bounds, tokens.length)
        : tokens.length - 1;

    mode = { kind: 'inspecting', targetId: id, tokens, selectedIdx };
    syncOverlayForMode();
    syncBar();
    return true;
  }

  function startSpliceFromInspect(spliceKind) {
    if (mode.kind !== 'inspecting') return;
    const item = deps.state.get(mode.targetId);
    if (!item || item.deleted || item.type !== 'latex') {
      clearSession(false);
      return;
    }
    const tok = mode.tokens[mode.selectedIdx];
    if (!tok) return;

    let prefix = '';
    let suffix = '';
    let hint = 'Draw replacement';
    if (spliceKind === 'replace') {
      prefix = item.content.slice(0, tok.start).trimEnd();
      suffix = item.content.slice(tok.end).trimStart();
      hint = 'Draw replacement';
    } else if (spliceKind === 'insert-before') {
      prefix = item.content.slice(0, tok.start).trimEnd();
      suffix = item.content.slice(tok.start).trimStart();
      hint = 'Draw to insert';
    } else {
      prefix = item.content.slice(0, tok.end).trimEnd();
      suffix = item.content.slice(tok.end).trimStart();
      hint = 'Draw to insert';
    }

    sessionStrokes = [];
    currentChunkDisplay = '';
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    currentSelectedIdx = 0;
    lastPointCount = 0;

    mode = {
      kind: 'splicing',
      targetId: item.id,
      origin: spliceKind,
      prefix,
      suffix,
      expectedContent: item.content,
      anchor: { x: item.x, y: item.y, scale: item.scale || 1 },
      color: item.color || deps.getColor(),
      hideTarget: false,
      hint,
    };
    syncOverlayForMode();
    syncBar();
  }

  function runInspectQuickAction(action) {
    if (mode.kind !== 'inspecting') return;
    const item = deps.state.get(mode.targetId);
    if (!item || item.deleted || item.type !== 'latex') {
      clearSession(false);
      return;
    }

    const { latex: nextLatex, nextIdx } = applyTokenQuickAction(
      item.content,
      mode.tokens,
      mode.selectedIdx,
      action
    );
    if (!nextLatex.trim()) {
      deps.onToast('Use raw editor (✎) to delete the entire equation');
      return;
    }

    isCommittingLocal = true;
    const saved = deps.onCommitLatex({
      id: item.id,
      wx: item.x,
      wy: item.y,
      content: nextLatex,
      mode: item.mode || 'math',
      color: item.color || deps.getColor(),
      scale: item.scale || 1,
    });
    isCommittingLocal = false;

    if (saved) {
      sessionCache.invalidate(saved.id);
      deps.latexOverlay.flashCommitted(saved.id);
      const nextTokens = tokenizeLatexTopLevel(saved.content);
      if (nextTokens.length === 0) {
        mode = { kind: 'idle' };
      } else {
        mode = {
          kind: 'inspecting',
          targetId: saved.id,
          tokens: nextTokens,
          selectedIdx: Math.min(nextIdx, nextTokens.length - 1),
        };
      }
      syncOverlayForMode();
      syncBar();
    }
  }

  function startAppendSplice(targetId) {
    const item = deps.state.get(targetId);
    if (!item || item.deleted || item.type !== 'latex') return false;
    mode = {
      kind: 'splicing',
      targetId: item.id,
      origin: 'append',
      prefix: item.content,
      suffix: '',
      expectedContent: item.content,
      anchor: { x: item.x, y: item.y, scale: item.scale || 1 },
      color: item.color || deps.getColor(),
      hideTarget: false,
      hint: 'Continuing…',
    };
    syncOverlayForMode();
    return true;
  }

  // --- Quick-Fix Swap & Explicit Undo-Last-Chunk ---

  function swapQuickFixAlternative(alt, idx) {
    if (mode.kind !== 'quickfix') return;
    const targetId = mode.targetId;
    const entry = sessionCache.get(targetId);
    const item = deps.state.get(targetId);
    if (!entry || !sessionCache.isFreshForItem(entry, item)) {
      mode = { kind: 'idle' };
      syncBar();
      return;
    }

    const placement = entry.isSplice
      ? { wx: item.x, wy: item.y, scale: item.scale || 1 }
      : computePlacementForLatex(alt.commit, entry.bounds);

    isCommittingLocal = true;
    const saved = deps.onCommitLatex({
      id: targetId,
      wx: placement.wx,
      wy: placement.wy,
      content: alt.commit,
      mode: 'math',
      color: item.color || deps.getColor(),
      scale: placement.scale,
    });
    isCommittingLocal = false;

    if (saved) {
      sessionCache.updateAfterSwap(targetId, {
        content: saved.content,
        displayLatex: alt.display,
        selectedIdx: idx,
        itemX: saved.x,
        itemY: saved.y,
        itemScale: saved.scale || 1,
      });
      deps.latexOverlay.flashCommitted(saved.id);
      syncBar();
    }
  }

  /**
   * Explicit Undo (`↩` / `Ctrl+Z`) right after commit/append: pops ONLY the last committed chunk
   * back into live ghost-ink strokes, keeping any locked prefix/suffix solid!
   */
  function reopenLastChunkAsInk(id) {
    const entry = sessionCache.get(id);
    const item = deps.state.get(id);
    if (!entry || !sessionCache.isFreshForItem(entry, item) || entry.strokes.length === 0) {
      return false;
    }

    const aligned = transformCachedStrokes(
      entry.strokes,
      { x: entry.itemX, y: entry.itemY, scale: entry.itemScale },
      { x: item.x, y: item.y, scale: item.scale || 1 }
    );

    // Consume lastCommittedId so undoing all re-opened strokes falls through to Board History Undo
    sessionCache.setLastCommittedId(null);
    lastClearedStrokes = [];

    sessionStrokes = aligned.map((pts) => makeDrawStroke(pts, item.color || deps.getColor()));
    currentAlternatives = entry.alternatives.map((a) => ({ ...a }));
    currentSelectedIdx = entry.selectedIdx;
    currentDisplayLatex = entry.displayLatex;
    currentCommitLatex = entry.content;
    currentChunkDisplay =
      currentAlternatives[currentSelectedIdx]?.chipDisplay || entry.displayLatex;
    lastPointCount = entry.pointCount;

    mode = {
      kind: 'splicing',
      targetId: item.id,
      origin: entry.isSplice ? 'append' : 'reopen',
      prefix: entry.splicePrefix,
      suffix: entry.spliceSuffix,
      expectedContent: item.content,
      anchor: { x: item.x, y: item.y, scale: item.scale || 1 },
      color: item.color || deps.getColor(),
      hideTarget: !entry.isSplice,
      hint: 'Editing last chunk',
    };

    syncOverlayForMode();
    syncCanvasGhostInk();
    syncBar();
    broadcastLiveDraft();
    return true;
  }

  // --- Recognition Pipeline ---

  function applyRecognitionResult(res) {
    needsRecognize = false;
    lastPointCount = res.pointCount || 0;
    const rawAlts = res.alternatives || [];

    if (mode.kind === 'splicing' && (mode.prefix || mode.suffix)) {
      const { prefix, suffix } = mode;
      currentChunkDisplay = res.displayLatex || '';
      currentDisplayLatex = joinSpliceLatex(prefix, res.displayLatex || '', suffix);
      currentCommitLatex = joinSpliceLatex(
        prefix,
        res.commitLatex || res.displayLatex || '',
        suffix
      );
      // Keep fix chips compact: `chipDisplay` shows ONLY the new chunk, while `commit` splices full LaTeX!
      currentAlternatives = rawAlts.map((a) => ({
        raw: a.raw,
        chipDisplay: a.display,
        display: joinSpliceLatex(prefix, a.display, suffix),
        commit: joinSpliceLatex(prefix, a.commit, suffix),
        logProb: a.logProb,
      }));
    } else {
      currentChunkDisplay = res.displayLatex || '';
      currentDisplayLatex = res.displayLatex || '';
      currentCommitLatex = res.commitLatex || currentDisplayLatex;
      currentAlternatives = rawAlts.map((a) => ({
        ...a,
        chipDisplay: a.display,
      }));
    }
    currentSelectedIdx = 0;

    const nearCap = Boolean(res.maxPoints && lastPointCount >= res.maxPoints * 0.85);
    if (nearCap && !nearCapNotified) {
      nearCapNotified = true;
      deps.onToast('Chunk getting long — tap ✓ to place & continue');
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
      lastPointCount = 0;
      currentChunkDisplay = '';
      currentDisplayLatex = '';
      currentCommitLatex = '';
      currentAlternatives = [];
      currentSelectedIdx = 0;
      if (mode.kind === 'drawing' || (mode.kind === 'splicing' && (mode.origin === 'append' || mode.origin === 'reopen'))) {
        mode = { kind: 'idle' };
        syncOverlayForMode();
      }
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
        const res = await recognizer.recognize(snapshot, 5);
        if (res.stale || sessionStrokes.length === 0) return;
        applyRecognitionResult(res);
      } catch (err) {
        needsRecognize = false;
        syncBar();
        deps.onToast(err?.message || 'Math recognition error');
      }
    }, RECOGNIZE_DEBOUNCE_MS);
  }

  // --- Commit / Undo / Clear ---

  function persistCurrentSession(opts = {}) {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const rawStrokes = sessionStrokes.map((s) => s.rawPoints);
    const inkBounds = computeStrokesBounds(rawStrokes);
    if (!content || !inkBounds) return null;

    const isSplicing = mode.kind === 'splicing';
    const targetId = isSplicing ? mode.targetId : null;
    const isPatchSplice = Boolean(isSplicing && !mode.hideTarget);
    const splicePrefix = isSplicing ? mode.prefix : '';
    const spliceSuffix = isSplicing ? mode.suffix : '';

    const placement = isPatchSplice
      ? { wx: mode.anchor.x, wy: mode.anchor.y, scale: mode.anchor.scale }
      : computePlacementForLatex(content, inkBounds);

    const existingItem = targetId ? deps.state.get(targetId) : null;
    const color = existingItem?.color || deps.getColor();
    const savedDisplay = currentDisplayLatex || content;
    const savedAlts = currentAlternatives.map((a) => ({ ...a }));
    const savedSelectedIdx = currentSelectedIdx;
    const savedPointCount = lastPointCount;
    const savedActive = opts.keepActiveStroke ? activeStroke : null;

    clearSession(false);
    if (savedActive) activeStroke = savedActive;

    isCommittingLocal = true;
    const saved = deps.onCommitLatex({
      id: targetId,
      wx: placement.wx,
      wy: placement.wy,
      content,
      mode: 'math',
      color,
      scale: placement.scale,
    });
    isCommittingLocal = false;

    if (!saved) return null;

    deps.latexOverlay.flashCommitted(saved.id);
    sessionCache.remember({
      id: saved.id,
      strokes: rawStrokes,
      pointCount: savedPointCount,
      content: saved.content,
      displayLatex: savedDisplay,
      splicePrefix,
      spliceSuffix,
      alternatives: savedAlts,
      selectedIdx: savedSelectedIdx,
      itemX: saved.x,
      itemY: saved.y,
      itemScale: saved.scale || 1,
      bounds: inkBounds,
      isSplice: isPatchSplice,
    });

    if (opts.enableQuickFix) {
      mode = { kind: 'quickfix', targetId: saved.id };
      syncOverlayForMode();
      syncBar();
    }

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
        const res = await recognizer.recognize(snapshot, 5);
        if (!res.stale && sessionStrokes.length > 0) {
          applyRecognitionResult(res);
        }
      } catch {
        // Fall through to best available recognition
      }
    }
    return Boolean(persistCurrentSession({ keepActiveStroke: false, enableQuickFix: true }));
  }

  function autoCommitPreviousLine() {
    return Boolean(persistCurrentSession({ keepActiveStroke: true, enableQuickFix: false }));
  }

  function undoLastInkStroke() {
    if (mode.kind === 'inspecting') return false;
    if (sessionStrokes.length === 0) {
      if (mode.kind === 'splicing') return false;
      if (lastClearedStrokes.length > 0) {
        sessionStrokes = lastClearedStrokes;
        lastClearedStrokes = [];
        mode = { kind: 'drawing' };
        syncOverlayForMode();
        syncCanvasGhostInk();
        scheduleRecognition();
        deps.onToast('Restored cleared ink');
        return true;
      }
      const lastFresh = getFreshLastCommitted();
      if (lastFresh && reopenLastChunkAsInk(lastFresh.id)) {
        deps.onToast(lastFresh.isSplice ? 'Re-opened last chunk as ink' : 'Re-opened last equation as ink');
        return true;
      }
      return false;
    }
    recognizer.cancel();
    sessionStrokes.pop();
    syncCanvasGhostInk();
    scheduleRecognition();
    return true;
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
    lastPointCount = 0;

    if (allowUndo && sessionStrokes.length > 0 && mode.kind === 'drawing') {
      lastClearedStrokes = sessionStrokes.slice();
    } else if (!allowUndo) {
      lastClearedStrokes = [];
      if (sessionStrokes.length === 0) {
        sessionCache.setLastCommittedId(null);
      }
    }

    sessionStrokes = [];
    activeStroke = null;
    currentChunkDisplay = '';
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    currentSelectedIdx = 0;
    mode = { kind: 'idle' };

    syncOverlayForMode();
    syncCanvasGhostInk();
    deps.onLatexDraft(null);
    syncBar();

    if (!isActiveTool) {
      strip.hide();
    }
  }

  function finishAndHide() {
    activeStroke = null;
    if (sessionStrokes.length > 0 && (currentCommitLatex || currentDisplayLatex).trim()) {
      persistCurrentSession({ keepActiveStroke: false, enableQuickFix: false });
    } else {
      clearSession(false);
    }
    sessionCache.setLastCommittedId(null);
    strip.hide();
  }

  function openInEditor() {
    if (mode.kind === 'inspecting' || mode.kind === 'quickfix') {
      const item = deps.state.get(mode.targetId);
      if (item && !item.deleted && item.type === 'latex') {
        const targetId = item.id;
        clearSession(false);
        deps.onOpenLatexEditor({
          id: targetId,
          wx: item.x,
          wy: item.y,
          content: item.content,
          mode: item.mode || 'math',
          color: item.color || deps.getColor(),
        });
      }
      return;
    }

    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const bounds = computeStrokesBounds(sessionStrokes.map((s) => s.rawPoints));
    if (!bounds && mode.kind !== 'splicing') return;

    const targetId = mode.kind === 'splicing' ? mode.targetId : null;
    const existingItem = targetId ? deps.state.get(targetId) : null;
    const wx = existingItem ? existingItem.x : bounds ? bounds.minX : 0;
    const wy = existingItem ? existingItem.y : bounds ? bounds.minY : 0;
    const color = existingItem?.color || deps.getColor();
    clearSession(false);
    deps.onOpenLatexEditor({ id: targetId, wx, wy, content, mode: 'math', color });
  }

  function resetForRoom() {
    sessionCache.clear();
    clearSession(false);
    if (!isActiveTool) {
      strip.hide();
    }
  }

  function cancelTapDot() {
    if (mode.kind === 'inspecting') {
      clearSession(false);
      return;
    }
    if (activeStroke?.activatedAppend) {
      clearSession(false);
      return;
    }
    activeStroke = null;
    if (sessionStrokes.length > 0) {
      const last = sessionStrokes[sessionStrokes.length - 1];
      const b = computeStrokesBounds([last.rawPoints]);
      const dotTol = 6 / Math.max(0.15, deps.viewport.scale);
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
      if (sessionStrokes.length === 0 && mode.kind === 'quickfix') {
        swapQuickFixAlternative(alt, idx);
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
    onInspectSelectToken(idx) {
      if (mode.kind !== 'inspecting') return;
      mode = { ...mode, selectedIdx: idx };
      syncBar();
    },
    onInspectStartSplice(spliceKind) {
      startSpliceFromInspect(spliceKind);
    },
    onInspectQuickAction(action) {
      runInspectQuickAction(action);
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
    if (!strip.isVisible() && sessionStrokes.length === 0 && mode.kind === 'idle') return;
    finishAndHide();
  });

  // Keep LRU cache, Token Inspect, and in-flight splices consistent with Undo/Redo & remote peers
  deps.bus.on('state:change', ({ source, items }) => {
    if (isCommittingLocal || !items || items.length === 0) return;
    let shouldRefresh = false;

    for (const it of items) {
      if (!it) continue;

      const cached = sessionCache.get(it.id);
      if (cached && (it.deleted || it.content !== cached.content)) {
        sessionCache.invalidate(it.id);
        shouldRefresh = true;
      }

      const last = sessionCache.getLastCommitted();
      if (source === 'local' && last && it.id !== last.id) {
        sessionCache.setLastCommittedId(null);
        if (mode.kind === 'quickfix') mode = { kind: 'idle' };
        shouldRefresh = true;
      }

      if (mode.kind === 'quickfix' && it.id === mode.targetId) {
        if (it.deleted || !sessionCache.isFreshForItem(sessionCache.get(it.id), it)) {
          mode = { kind: 'idle' };
          shouldRefresh = true;
        }
      } else if (mode.kind === 'inspecting' && it.id === mode.targetId) {
        if (it.deleted) {
          mode = { kind: 'idle' };
          syncOverlayForMode();
          shouldRefresh = true;
        } else {
          const nextTokens = tokenizeLatexTopLevel(it.content);
          mode =
            nextTokens.length > 0
              ? {
                  kind: 'inspecting',
                  targetId: it.id,
                  tokens: nextTokens,
                  selectedIdx: Math.min(mode.selectedIdx, nextTokens.length - 1),
                }
              : { kind: 'idle' };
          syncOverlayForMode();
          shouldRefresh = true;
        }
      } else if (mode.kind === 'splicing' && it.id === mode.targetId) {
        if (it.deleted || it.content !== mode.expectedContent) {
          const hadContext = Boolean(mode.prefix || mode.suffix);
          mode = sessionStrokes.length > 0 ? { kind: 'drawing' } : { kind: 'idle' };
          syncOverlayForMode();
          if (sessionStrokes.length > 0) {
            deps.onToast('Equation modified externally — saving as new');
            if (hadContext) scheduleRecognition();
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
      activeStroke = null;
      if (nextToolId === 'pan' && sessionStrokes.length > 0) {
        syncCanvasGhostInk();
        return;
      }
      finishAndHide();
    },

    onPointerDown(ev) {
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
        deps.onToast('Tap any equation to patch · Draw at right edge to continue');
      }

      const id = makeId('ink');
      const pt = /** @type {[number, number]} */ ([round2(ev.wx), round2(ev.wy)]);
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);

      const canAutoCommitHere =
        mode.kind === 'drawing' || (mode.kind === 'splicing' && mode.origin === 'append');
      const startsNewLine =
        autoCommitEnabled &&
        canAutoCommitHere &&
        !debounceTimer &&
        !needsRecognize &&
        sessionStrokes.length > 0 &&
        Boolean((currentCommitLatex || currentDisplayLatex).trim()) &&
        shouldAutoCommitNewStroke(pt, existingRaw, deps.viewport.scale);

      // Right-edge append check ONLY when idle/quickfix/inspecting (committed math stays solid!)
      let appendTarget = null;
      const isIdleForNewTarget =
        sessionStrokes.length === 0 &&
        (mode.kind === 'idle' || mode.kind === 'quickfix' || mode.kind === 'inspecting');
      if (isIdleForNewTarget) {
        const candidates = deps.latexOverlay.getAllLatexBounds().map((c) => ({
          id: c.id,
          bounds: c.bounds,
          scale: c.item.scale || 1,
        }));
        appendTarget = findContinuationTarget(pt, candidates, deps.viewport.scale);
      }

      const tapLatexId = isIdleForNewTarget ? ev.latexId || null : null;

      activeStroke = {
        id,
        rawPoints: [pt],
        startSx: ev.sx,
        startSy: ev.sy,
        showThresholdPx: tapLatexId ? 6 : 2.5,
        shown: false,
        startsNewLine,
        appendTarget,
        activatedAppend: false,
        tapLatexId,
        tapWx: ev.wx,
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
        const threshold = activeStroke.showThresholdPx || 2.5;
        if (Math.hypot(ev.sx - activeStroke.startSx, ev.sy - activeStroke.startSy) >= threshold) {
          activeStroke.shown = true;

          if (activeStroke.startsNewLine) {
            activeStroke.startsNewLine = false;
            autoCommitPreviousLine();
            mode = { kind: 'drawing' };
            syncOverlayForMode();
          } else if (activeStroke.appendTarget && sessionStrokes.length === 0) {
            const target = activeStroke.appendTarget;
            activeStroke.appendTarget = null;
            if (startAppendSplice(target.id)) {
              activeStroke.activatedAppend = true;
            }
          } else if (mode.kind === 'idle' || mode.kind === 'quickfix' || mode.kind === 'inspecting') {
            mode = { kind: 'drawing' };
            syncOverlayForMode();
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
      const finished = activeStroke;
      activeStroke = null;

      // Single-tap on a committed equation while idle -> open modular Token Inspect!
      if (!finished.shown) {
        if (sessionStrokes.length === 0 && finished.tapLatexId) {
          enterInspectMode(finished.tapLatexId, finished.tapWx);
          return;
        }
        // Tapping empty space while inspecting closes Token Inspect cleanly
        if (sessionStrokes.length === 0 && !finished.tapLatexId && mode.kind === 'inspecting') {
          clearSession(false);
          return;
        }
        // Ignore stray taps in empty space or far outside current equation
        if (sessionStrokes.length === 0 || finished.startsNewLine) {
          return;
        }
      }

      if (finished.startsNewLine) {
        finished.startsNewLine = false;
        autoCommitPreviousLine();
        mode = { kind: 'drawing' };
        syncOverlayForMode();
      } else if (finished.appendTarget && sessionStrokes.length === 0) {
        const target = finished.appendTarget;
        finished.appendTarget = null;
        startAppendSplice(target.id);
      } else if (mode.kind === 'idle' || mode.kind === 'quickfix' || mode.kind === 'inspecting') {
        mode = { kind: 'drawing' };
        syncOverlayForMode();
      }

      finished.shown = true;

      // Scale-invariant scribble-through erase gesture against active ghost-ink strokes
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

    // Cancel ONLY the active stroke so 2-finger pinch-zoom works mid-equation cleanly
    onCancel() {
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
      return (
        sessionStrokes.length > 0 ||
        lastClearedStrokes.length > 0 ||
        mode.kind === 'inspecting' ||
        mode.kind === 'splicing' ||
        mode.kind === 'quickfix' ||
        Boolean(getFreshLastCommitted())
      );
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
