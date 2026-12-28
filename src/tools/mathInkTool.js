import { MathInkRecognizer } from '../ink/recognizer.js?v=7';
import { MathInkStripUI } from '../ink/liveStrip.js?v=7';
import {
  computeStrokesBounds,
  computeCommittedPlacement,
  detectScribbleErase,
  findContinuationTarget,
  shouldAutoCommitNewStroke,
  transformCachedStrokes,
} from '../ink/geometry.js?v=7';
import { joinContinuationLatex } from '../ink/mathAst.js?v=7';
import { InkSessionCache } from '../ink/sessionCache.js?v=7';
import { makeId, round2 } from '../core/id.js';

const RECOGNIZE_DEBOUNCE_MS = 110;
const TOUCH_HINT_KEY = 'nanoboard.mathink.hintShown';

/**
 * Live streaming Math Ink tool (`M`):
 * Orchestrates pointer lifecycle over pure, testable `src/ink/*` modules:
 * - `geometry.js`: scale matching, auto-commit lanes, continuation hysteresis, scribble erase
 * - `sessionCache.js`: local LRU stroke/alternatives memory (never bloats sync/storage)
 * - `recognizer.js`: lazy Web Worker + local INT8 BiGRU CTC model
 * - `liveStrip.js`: slim docked top bar + fix chips + responsive `Auto` toggle + mobile zoom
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
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let sessionStrokes = [];
  /** @type {Array<{ id: string, rawPoints: Array<[number, number]>, drawItem: import('../model/types.js').StrokeItem }>} */
  let lastClearedStrokes = [];
  /** @type {any} */
  let activeStroke = null;

  // In-place continuation / re-hydration state (zero BoardState mutation until commit)
  /** @type {string | null} */
  let editingId = null;
  let editingExpectedContent = '';
  let appendPrefixLatex = '';
  /** @type {{ x: number, y: number, scale: number } | null} */
  let appendTargetAnchor = null;

  // Just-committed quick-fix state (lets user swap fix chips, Undo-to-ink, or Edit with 0 tool switches)
  /** @type {string | null} */
  let quickFixId = null;
  let isCommittingLocal = false;

  let currentDisplayLatex = '';
  let currentCommitLatex = '';
  let currentAlternatives = [];
  let currentSelectedIdx = 0;
  let lastPointCount = 0;

  let debounceTimer = null;
  let needsRecognize = false;
  let isActiveTool = false;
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

  function clearOverlayHighlights() {
    deps.latexOverlay.setHiddenId(null);
    deps.latexOverlay.setContinuationId(null);
  }

  function resetContinuationState() {
    editingId = null;
    editingExpectedContent = '';
    appendPrefixLatex = '';
    appendTargetAnchor = null;
    clearOverlayHighlights();
  }

  function syncIdleBarState() {
    const qEntry = quickFixId ? sessionCache.get(quickFixId) : null;
    const qItem = quickFixId ? deps.state.get(quickFixId) : null;
    const hasQuickFix = Boolean(qEntry && sessionCache.isFreshForItem(qEntry, qItem));
    if (!hasQuickFix) quickFixId = null;

    const lastFresh = getFreshLastCommitted();
    const canReopenLast = Boolean(lastFresh && lastFresh.strokes.length > 0);

    if (hasQuickFix && qEntry) {
      strip.update({
        strokeCount: 0,
        canUndoClear: lastClearedStrokes.length > 0,
        canReopenLast,
        quickFixMode: true,
        continuing: false,
        recognizing: false,
        displayLatex: qEntry.displayLatex,
        alternatives: qEntry.alternatives,
        selectedIdx: qEntry.selectedIdx,
        nearCap: false,
      });
    } else {
      strip.update({
        strokeCount: 0,
        canUndoClear: lastClearedStrokes.length > 0,
        canReopenLast,
        quickFixMode: false,
        continuing: false,
        recognizing: false,
        displayLatex: '',
        alternatives: [],
        selectedIdx: 0,
        nearCap: false,
      });
    }
  }

  function computePlacementForLatex(content, inkBounds) {
    const naturalSize = deps.latexOverlay.measureNaturalSize(content, 'math');
    return computeCommittedPlacement({
      inkBounds,
      naturalSize,
      viewportScale: deps.viewport.scale,
    });
  }

  /**
   * Swap a just-committed node's LaTeX in-place when the user taps a fix chip right after commit.
   */
  function swapQuickFixAlternative(alt, idx) {
    if (!quickFixId) return;
    const entry = sessionCache.get(quickFixId);
    const item = deps.state.get(quickFixId);
    if (!entry || !sessionCache.isFreshForItem(entry, item)) {
      quickFixId = null;
      syncIdleBarState();
      return;
    }

    const placement = entry.isAppend
      ? { wx: item.x, wy: item.y, scale: item.scale || 1 }
      : computePlacementForLatex(alt.commit, entry.bounds);
    isCommittingLocal = true;
    const saved = deps.onCommitLatex({
      id: quickFixId,
      wx: placement.wx,
      wy: placement.wy,
      content: alt.commit,
      mode: 'math',
      color: item.color || deps.getColor(),
      scale: placement.scale,
    });
    isCommittingLocal = false;

    if (saved) {
      sessionCache.updateAfterSwap(quickFixId, {
        content: saved.content,
        displayLatex: alt.display,
        selectedIdx: idx,
        itemX: saved.x,
        itemY: saved.y,
        itemScale: saved.scale || 1,
      });
      deps.latexOverlay.flashCommitted(saved.id);
    }
  }

  /**
   * Re-open a cached committed node back into live ghost-ink strokes (in-place edit of `entry.id`).
   * @param {string} id
   * @returns {boolean}
   */
  function reopenCommittedAsInk(id) {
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
    quickFixId = null;
    lastClearedStrokes = [];
    editingId = item.id;
    editingExpectedContent = item.content;
    appendPrefixLatex = '';
    appendTargetAnchor = null;

    sessionStrokes = aligned.map((pts) => makeDrawStroke(pts, item.color || deps.getColor()));
    currentDisplayLatex = entry.displayLatex;
    currentCommitLatex = entry.content;
    currentAlternatives = entry.alternatives.map((a) => ({ ...a }));
    currentSelectedIdx = entry.selectedIdx;
    lastPointCount = entry.pointCount;

    deps.latexOverlay.setContinuationId(null);
    deps.latexOverlay.setHiddenId(editingId);
    syncCanvasGhostInk();
    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      canReopenLast: false,
      quickFixMode: false,
      continuing: true,
      recognizing: false,
      displayLatex: currentDisplayLatex,
      alternatives: currentAlternatives,
      selectedIdx: currentSelectedIdx,
      nearCap: false,
    });
    broadcastLiveDraft();
    return true;
  }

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
      if (sessionStrokes.length === 0 && quickFixId) {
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
      currentDisplayLatex = alt.display;
      currentCommitLatex = alt.commit;
      strip.update({ recognizing: false, selectedIdx: idx });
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
    if (!strip.isVisible() && sessionStrokes.length === 0 && !quickFixId) return;
    finishAndHide();
  });

  // Keep LRU cache & in-place edits consistent with Undo/Redo, raw LaTeX edits, and remote peers
  deps.bus.on('state:change', ({ source, items }) => {
    if (isCommittingLocal || !items || items.length === 0) return;
    let shouldRefreshIdle = false;
    for (const it of items) {
      if (!it) continue;

      const cached = sessionCache.get(it.id);
      if (cached && (it.deleted || it.content !== cached.content)) {
        sessionCache.invalidate(it.id);
        shouldRefreshIdle = true;
      }

      // If user performed another local board edit after committing Math Ink, clear
      // "re-open last equation on Undo" so Ctrl+Z undoes the newer board action instead.
      const last = sessionCache.getLastCommitted();
      if (source === 'local' && last && it.id !== last.id) {
        sessionCache.setLastCommittedId(null);
        quickFixId = null;
        shouldRefreshIdle = true;
      }

      if (it.id === quickFixId) {
        if (it.deleted || !sessionCache.isFreshForItem(sessionCache.get(it.id), it)) {
          quickFixId = null;
          shouldRefreshIdle = true;
        }
      }

      if (it.id === editingId && (it.deleted || it.content !== editingExpectedContent)) {
        const wasAppend = Boolean(appendPrefixLatex);
        resetContinuationState();
        if (sessionStrokes.length > 0) {
          deps.onToast('Equation modified externally — saving as new');
          strip.update({ continuing: false });
          if (wasAppend) {
            scheduleRecognition();
          }
        }
      }
    }
    if (shouldRefreshIdle && sessionStrokes.length === 0 && strip.isVisible()) {
      syncIdleBarState();
    }
  });

  function computeSessionBounds() {
    const raw = sessionStrokes.map((s) => s.rawPoints);
    if (activeStroke && activeStroke.shown) raw.push(activeStroke.rawPoints);
    return computeStrokesBounds(raw);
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
    const placement = appendTargetAnchor
      ? { wx: appendTargetAnchor.x, wy: appendTargetAnchor.y, scale: appendTargetAnchor.scale }
      : computePlacementForLatex(currentDisplayLatex, bounds);
    deps.onLatexDraft({
      wx: placement.wx,
      wy: placement.wy,
      scale: placement.scale,
      latex: currentDisplayLatex,
      color: deps.getColor(),
    });
  }

  function applyRecognitionResult(res) {
    needsRecognize = false;
    lastPointCount = res.pointCount || 0;

    const rawAlts = res.alternatives || [];
    if (appendPrefixLatex) {
      const mergedAlts = rawAlts.map((a) => ({
        raw: joinContinuationLatex(appendPrefixLatex, a.raw),
        display: joinContinuationLatex(appendPrefixLatex, a.display),
        commit: joinContinuationLatex(appendPrefixLatex, a.commit),
        logProb: a.logProb,
      }));
      currentDisplayLatex = joinContinuationLatex(appendPrefixLatex, res.displayLatex || '');
      currentCommitLatex = joinContinuationLatex(
        appendPrefixLatex,
        res.commitLatex || res.displayLatex || ''
      );
      currentAlternatives = mergedAlts;
    } else {
      currentDisplayLatex = res.displayLatex || '';
      currentCommitLatex = res.commitLatex || currentDisplayLatex;
      currentAlternatives = rawAlts;
    }
    currentSelectedIdx = 0;

    const nearCap = Boolean(res.maxPoints && lastPointCount >= res.maxPoints * 0.85);
    if (nearCap && !nearCapNotified) {
      nearCapNotified = true;
      deps.onToast('Equation getting long — tap ✓ to place & continue');
    } else if (!nearCap) {
      nearCapNotified = false;
    }

    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      canReopenLast: false,
      quickFixMode: false,
      continuing: Boolean(editingId),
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
      lastPointCount = 0;
      currentDisplayLatex = '';
      currentCommitLatex = '';
      currentAlternatives = [];
      currentSelectedIdx = 0;
      resetContinuationState();
      deps.onLatexDraft(null);
      syncIdleBarState();
      return;
    }

    needsRecognize = true;
    strip.update({
      strokeCount: sessionStrokes.length,
      canUndoClear: false,
      canReopenLast: false,
      quickFixMode: false,
      continuing: Boolean(editingId),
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
      if (lastClearedStrokes.length > 0) {
        sessionStrokes = lastClearedStrokes;
        lastClearedStrokes = [];
        quickFixId = null;
        syncCanvasGhostInk();
        scheduleRecognition();
        deps.onToast('Restored cleared ink');
        return true;
      }
      const lastFresh = getFreshLastCommitted();
      if (lastFresh && reopenCommittedAsInk(lastFresh.id)) {
        deps.onToast('Re-opened last equation as ink');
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

  /**
   * Clear current ghost-ink session. Stashes strokes when `allowUndo=true` so
   * an accidental Clear tap can be undone with a single tap on Undo.
   * Always unhides any re-hydrated node cleanly without mutating BoardState.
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
    lastPointCount = 0;

    if (allowUndo && sessionStrokes.length > 0 && !editingId) {
      lastClearedStrokes = sessionStrokes.slice();
    } else if (!allowUndo) {
      lastClearedStrokes = [];
      if (sessionStrokes.length === 0) {
        quickFixId = null;
        sessionCache.setLastCommittedId(null);
      }
    } else if (sessionStrokes.length === 0) {
      // Pressing Esc while idle dismisses quick-fix chips cleanly
      quickFixId = null;
    }

    sessionStrokes = [];
    activeStroke = null;
    currentDisplayLatex = '';
    currentCommitLatex = '';
    currentAlternatives = [];
    currentSelectedIdx = 0;
    resetContinuationState();
    syncCanvasGhostInk();
    deps.onLatexDraft(null);
    syncIdleBarState();

    if (!isActiveTool) {
      strip.hide();
    }
  }

  /**
   * Persist the current session's LaTeX to BoardState (either creating a new node or
   * updating `editingId` in-place), matching scale & anchor to the drawn ink.
   * @param {{ keepActiveStroke?: boolean, enableQuickFix?: boolean }} [opts]
   */
  function persistCurrentSession(opts = {}) {
    const content = (currentCommitLatex || currentDisplayLatex).trim();
    const rawStrokes = sessionStrokes.map((s) => s.rawPoints);
    const inkBounds = computeStrokesBounds(rawStrokes);
    if (!content || !inkBounds) return null;

    const targetId = editingId;
    const isAppend = Boolean(appendPrefixLatex && appendTargetAnchor && targetId);
    const placement = isAppend
      ? {
          wx: appendTargetAnchor.x,
          wy: appendTargetAnchor.y,
          scale: appendTargetAnchor.scale,
        }
      : computePlacementForLatex(content, inkBounds);

    const savedStrokes = isAppend ? [] : rawStrokes;
    const savedPointCount = isAppend ? 999 : lastPointCount;
    const savedDisplay = currentDisplayLatex || content;
    const savedAlts = currentAlternatives.map((a) => ({ ...a }));
    const savedSelectedIdx = currentSelectedIdx;
    const savedActive = opts.keepActiveStroke ? activeStroke : null;
    const existingItem = targetId ? deps.state.get(targetId) : null;
    const color = existingItem?.color || deps.getColor();

    // Clear active session & unhide before committing so overlay renders cleanly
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
      strokes: savedStrokes,
      pointCount: savedPointCount,
      content: saved.content,
      displayLatex: savedDisplay,
      alternatives: savedAlts,
      selectedIdx: savedSelectedIdx,
      itemX: saved.x,
      itemY: saved.y,
      itemScale: saved.scale || 1,
      bounds: inkBounds,
      isAppend,
    });

    if (opts.enableQuickFix) {
      quickFixId = saved.id;
      syncIdleBarState();
    } else {
      quickFixId = null;
    }

    return saved;
  }

  async function commitCurrent() {
    if (sessionStrokes.length === 0) return false;

    // Flush pending recognition if user tapped ✓ or Enter <110ms after finishing a stroke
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

  function finishAndHide() {
    activeStroke = null;
    if (sessionStrokes.length > 0 && (currentCommitLatex || currentDisplayLatex).trim()) {
      persistCurrentSession({ keepActiveStroke: false, enableQuickFix: false });
    } else {
      quickFixId = null;
      clearSession(false);
    }
    sessionCache.setLastCommittedId(null);
    strip.hide();
  }

  function openInEditor() {
    if (sessionStrokes.length === 0 && quickFixId) {
      const item = deps.state.get(quickFixId);
      if (item && !item.deleted && item.type === 'latex') {
        const targetId = item.id;
        quickFixId = null;
        syncIdleBarState();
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
    const bounds = computeSessionBounds();
    if (!bounds) return;

    const targetId = editingId;
    const existingItem = targetId ? deps.state.get(targetId) : null;
    const wx = existingItem ? existingItem.x : bounds.minX;
    const wy = existingItem ? existingItem.y : bounds.minY;
    const color = existingItem?.color || deps.getColor();
    clearSession(false);
    deps.onOpenLatexEditor({ id: targetId, wx, wy, content, mode: 'math', color });
  }

  function resetForRoom() {
    quickFixId = null;
    sessionCache.clear();
    clearSession(false);
    if (!isActiveTool) {
      strip.hide();
    }
  }

  /**
   * Activate a deferred continuation target once the user's stroke moves >= 2.5px
   * (so double-tapping a LaTeX node to open the editor never triggers continuation).
   */
  function activateContinuation(target) {
    const item = deps.state.get(target.id);
    if (!item || item.deleted || item.type !== 'latex') return;

    if (target.mode === 'rehydrate') {
      const entry = sessionCache.get(target.id);
      if (entry && sessionCache.canRehydrate(entry, item)) {
        const aligned = transformCachedStrokes(
          entry.strokes,
          { x: entry.itemX, y: entry.itemY, scale: entry.itemScale },
          { x: item.x, y: item.y, scale: item.scale || 1 }
        );
        editingId = item.id;
        editingExpectedContent = item.content;
        appendPrefixLatex = '';
        appendTargetAnchor = null;
        sessionStrokes = aligned.map((pts) => makeDrawStroke(pts, item.color || deps.getColor()));
        deps.latexOverlay.setContinuationId(null);
        deps.latexOverlay.setHiddenId(editingId);
        return;
      }
    }

    // Append mode: lock existing LaTeX prefix and recognize only the new continuation strokes
    editingId = item.id;
    editingExpectedContent = item.content;
    appendPrefixLatex = item.content;
    appendTargetAnchor = { x: item.x, y: item.y, scale: item.scale || 1 };
    deps.latexOverlay.setHiddenId(null);
    deps.latexOverlay.setContinuationId(editingId);
  }

  /**
   * Called by `ToolRegistry` right before opening `LatexEditorUI` via double-tap / `dblclick`
   * so tap #1 never leaks a stray dot into `sessionStrokes`.
   */
  function cancelTapDot() {
    if (activeStroke?.activatedContinuation) {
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

  return {
    id: 'mathink',
    label: 'Math Ink',
    cursor: 'crosshair',
    shortcut: 'M',

    onActivate() {
      isActiveTool = true;
      recognizer.preload();
      strip.show();
      if (sessionStrokes.length === 0) syncIdleBarState();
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
        deps.onToast('2 fingers to zoom · Scribble to erase · Double-tap math to edit');
      }

      const id = makeId('ink');
      const pt = /** @type {[number, number]} */ ([round2(ev.wx), round2(ev.wy)]);
      const existingRaw = sessionStrokes.map((s) => s.rawPoints);

      const startsNewLine =
        autoCommitEnabled &&
        !debounceTimer &&
        !needsRecognize &&
        sessionStrokes.length > 0 &&
        Boolean((currentCommitLatex || currentDisplayLatex).trim()) &&
        shouldAutoCommitNewStroke(pt, existingRaw, deps.viewport.scale);

      let continuationTarget = null;
      if (sessionStrokes.length === 0) {
        const candidates = deps.latexOverlay.getAllLatexBounds().map((c) => ({
          id: c.id,
          bounds: c.bounds,
          scale: c.item.scale || 1,
          canRehydrate: sessionCache.canRehydrate(sessionCache.get(c.id), c.item),
        }));
        continuationTarget = findContinuationTarget(pt, candidates, deps.viewport.scale);
      }

      // Defer drawing & state transitions until pointer moves >= threshold so pinch-zoom
      // and double-tap-to-edit (higher 8px threshold on a `.latex-node`) never flicker or hide nodes.
      activeStroke = {
        id,
        rawPoints: [pt],
        startSx: ev.sx,
        startSy: ev.sy,
        showThresholdPx: ev.latexId && continuationTarget ? 8 : 2.5,
        shown: false,
        startsNewLine,
        continuationTarget,
        activatedContinuation: false,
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
          quickFixId = null;

          if (activeStroke.startsNewLine) {
            activeStroke.startsNewLine = false;
            autoCommitPreviousLine();
          } else if (activeStroke.continuationTarget && sessionStrokes.length === 0) {
            const target = activeStroke.continuationTarget;
            activeStroke.continuationTarget = null;
            activeStroke.activatedContinuation = true;
            activateContinuation(target);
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

      // Ignore standalone < threshold taps when idle OR far outside the current equation
      // so accidental touches / double-tap-to-edit never commit or spawn 1-pt dot equations.
      if (!finished.shown && (sessionStrokes.length === 0 || finished.startsNewLine)) {
        return;
      }

      if (finished.startsNewLine) {
        finished.startsNewLine = false;
        autoCommitPreviousLine();
      }
      if (finished.continuationTarget && sessionStrokes.length === 0) {
        const target = finished.continuationTarget;
        finished.continuationTarget = null;
        activateContinuation(target);
      }

      finished.shown = true;
      quickFixId = null;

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
    // If this active stroke initiated continuation/re-hydration, revert it cleanly so
    // no committed node is ever stranded hidden or haloed.
    onCancel() {
      if (!activeStroke) return;
      const wasShown = activeStroke.shown;
      const startedContinuation = activeStroke.activatedContinuation;
      activeStroke = null;
      if (startedContinuation) {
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
        Boolean(quickFixId) ||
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
