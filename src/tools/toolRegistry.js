/**
 * Pluggable tool registry + unified Pointer Events dispatcher with universal
 * PC & mobile navigation (two-finger pinch-zoom/pan, wheel zoom, space/middle-drag).
 */
export class ToolRegistry {
  /**
   * @param {HTMLElement} stageEl
   * @param {{
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   *   viewport: import('../core/viewport.js').Viewport,
   *   history: import('../core/history.js').HistoryManager,
   *   isModalOrEditorOpen: () => boolean,
   *   hitTestLatex?: (wx: number, wy: number) => string | null,
   *   isNearSelectedHandle?: (wx: number, wy: number) => boolean,
   *   onOpenLatexNode: (id: string) => void,
   *   onToggleTheme: () => void,
   *   onCyclePattern?: () => void,
   *   onResetView?: () => void,
   *   onPrevPage?: () => void,
   *   onNextPage?: () => void,
   *   onClosePopovers?: () => boolean,
   *   onOpenShortcuts?: () => void,
   *   getNotebookScrollDelta?: (dx: number, dy: number) => { dx: number, dy: number } | null,
   *   onDeleteSelected: () => void,
   *   onCursorMove: (wx: number, wy: number) => void,
   * }} deps
   */
  constructor(stageEl, deps) {
    this.stageEl = stageEl;
    this.deps = deps;

    /** @type {Map<string, import('../model/types.js').Tool>} */
    this.tools = new Map();
    /** @type {string} */
    this.activeToolId = '';
    /** @type {import('../model/types.js').PaletteKey} */
    this.activeColor = 'ink';
    /** @type {import('../model/types.js').StrokeSize} */
    this.activeSize = 'md';
    /** @type {string | null} */
    this.selectedId = null;

    // Pointer / gesture tracking
    /** @type {Map<number, { x: number, y: number }>} */
    this._pointers = new Map();
    this._primaryPointerId = null;
    this._isPinching = false;
    this._lastPinchDist = 0;
    this._lastPinchMid = { x: 0, y: 0 };

    // Spacebar or middle-button temporary pan
    this._spaceDown = false;
    this._tempPanning = false;
    this._tempPanPointerId = null;
    this._tempPanLast = { x: 0, y: 0 };

    // Unified double-tap / double-click detection for LaTeX nodes (immune to setPointerCapture retargeting)
    this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };

    this._bindEvents();
  }

  /**
   * Register a pluggable tool.
   * @param {import('../model/types.js').Tool} tool
   */
  register(tool) {
    this.tools.set(tool.id, tool);
  }

  /**
   * @param {string} id
   */
  setActiveTool(id) {
    if (!this.tools.has(id) || this.activeToolId === id) return;
    const prev = this.getActiveTool();
    if (prev) {
      prev.onCancel?.();
      prev.onDeactivate?.(id);
    }
    this._pointers.clear();
    this._primaryPointerId = null;
    this._isPinching = false;
    this.activeToolId = id;
    this.stageEl.dataset.tool = id;
    if (id !== 'select') {
      this.setSelectedId(null);
    }
    this.getActiveTool()?.onActivate?.();
    this._updateCursor();
    this.deps.bus.emit('tool:change', { toolId: id });
  }

  /**
   * @returns {import('../model/types.js').Tool | undefined}
   */
  getActiveTool() {
    return this.tools.get(this.activeToolId);
  }

  /**
   * @param {import('../model/types.js').PaletteKey} color
   */
  setColor(color) {
    if (this.activeColor === color) return;
    this.activeColor = color;
    this.deps.bus.emit('style:change', { color: this.activeColor, size: this.activeSize });
  }

  /**
   * @param {import('../model/types.js').StrokeSize} size
   */
  setSize(size) {
    if (this.activeSize === size) return;
    this.activeSize = size;
    this.deps.bus.emit('style:change', { color: this.activeColor, size: this.activeSize });
  }

  /**
   * @param {string | null} id
   */
  setSelectedId(id) {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.deps.bus.emit('selection:change', { selectedId: id });
  }

  _updateCursor() {
    if (this._tempPanning) {
      this.stageEl.dataset.cursor = 'grabbing';
      return;
    }
    if (this._spaceDown) {
      this.stageEl.dataset.cursor = 'grab';
      return;
    }
    const tool = this.getActiveTool();
    this.stageEl.dataset.cursor = tool?.cursor || 'default';
  }

  /**
   * @param {PointerEvent} e
   * @returns {import('../model/types.js').ToolPointerEvent}
   */
  _makeToolEvent(e) {
    const rect = this.stageEl.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.deps.viewport.screenToWorld(sx, sy);
    const target = /** @type {Element | null} */ (e.target instanceof Element ? e.target : null);
    const latexEl = /** @type {HTMLElement | null} */ (target ? target.closest('.latex-node') : null);
    const isResizeHandle = Boolean(target && target.closest('.latex-resize-handle'));
    const isWidthHandle = Boolean(target && target.closest('.latex-width-handle'));
    const latexId =
      (latexEl && latexEl.dataset.id) ||
      (e.type === 'pointerdown' && this.deps.hitTestLatex?.(world.x, world.y)) ||
      null;
    return {
      originalEvent: e,
      sx,
      sy,
      wx: world.x,
      wy: world.y,
      pressure: typeof e.pressure === 'number' ? e.pressure : 0.5,
      latexEl,
      latexId,
      isResizeHandle,
      isWidthHandle,
    };
  }

  _bindEvents() {
    const el = this.stageEl;

    el.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    window.addEventListener('pointermove', (e) => this._onPointerMove(e));
    window.addEventListener('pointerup', (e) => this._onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this._onPointerUp(e));

    el.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
    el.addEventListener('dblclick', (e) => this._onDoubleClick(e));

    window.addEventListener('keydown', (e) => this._onKeyDown(e));
    window.addEventListener('keyup', (e) => this._onKeyUp(e));
    window.addEventListener('blur', () => this._onWindowBlur());
  }

  _onWindowBlur() {
    if (this._primaryPointerId !== null) {
      this.getActiveTool()?.onCancel?.();
      this._primaryPointerId = null;
    }
    this._pointers.clear();
    this._isPinching = false;
    this._tempPanning = false;
    this._tempPanPointerId = null;
    this._spaceDown = false;
    this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
    this._updateCursor();
  }

  /** @param {PointerEvent} e */
  _onPointerDown(e) {
    if (this.deps.isModalOrEditorOpen()) return;
    if (e.target instanceof Element && e.target.closest('.canvas-add-page-btn')) return;
    // Dismiss open popovers on canvas tap without drawing a stray dot
    if (this.deps.onClosePopovers?.()) return;

    const rect = this.stageEl.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Only track multi-touch pointers for pinch-zoom
    if (e.pointerType === 'touch') {
      // Ignore stray palm touch while an active pen/mouse stroke is in flight
      if (this._primaryPointerId !== null && this._pointers.size === 0) {
        return;
      }
      this._pointers.set(e.pointerId, { x: sx, y: sy });
    } else {
      // Stylus / mouse takes priority over an accidental resting palm touch
      if (this._primaryPointerId !== null && this._pointers.size > 0) {
        this.getActiveTool()?.onCancel?.();
        this._primaryPointerId = null;
      }
      this._pointers.clear();
      this._isPinching = false;
    }

    // 2-finger pinch-zoom & pan on touchscreens
    if (this._pointers.size === 2) {
      if (this._primaryPointerId !== null) {
        this.getActiveTool()?.onCancel?.();
        this._primaryPointerId = null;
      }
      this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
      this._tempPanning = false;
      this._isPinching = true;
      const pts = Array.from(this._pointers.values());
      this._lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      this._lastPinchMid = {
        x: (pts[0].x + pts[1].x) * 0.5,
        y: (pts[0].y + pts[1].y) * 0.5,
      };
      return;
    }

    if (this._pointers.size > 2 || this._primaryPointerId !== null) return;

    // Middle mouse button or Space + left-drag => temporary pan
    if (e.button === 1 || (e.button === 0 && this._spaceDown)) {
      e.preventDefault();
      this._tempPanning = true;
      this._tempPanPointerId = e.pointerId;
      this._tempPanLast = { x: sx, y: sy };
      this._updateCursor();
      return;
    }

    // Ignore right-click
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    const toolEv = this._makeToolEvent(e);

    // Unified double-tap / double-click on a LaTeX node opens editor directly across mouse,
    // trackpad, touch, and stylus (needed because setPointerCapture retargets native dblclick).
    // Never intercept grabs on or near a selected resize/width handle.
    const nearSelectedHandle =
      this.activeToolId === 'select' && Boolean(this.deps.isNearSelectedHandle?.(toolEv.wx, toolEv.wy));
    if (
      toolEv.latexId &&
      !toolEv.isResizeHandle &&
      !toolEv.isWidthHandle &&
      !nearSelectedHandle &&
      this.activeToolId !== 'eraser' &&
      this.activeToolId !== 'latex'
    ) {
      const now = Date.now();
      const tapDist = Math.hypot(sx - this._lastLatexTap.sx, sy - this._lastLatexTap.sy);
      if (
        this._lastLatexTap.id === toolEv.latexId &&
        now - this._lastLatexTap.time < 420 &&
        tapDist < 32
      ) {
        this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
        e.preventDefault();
        this.getActiveTool()?.cancelTapDot?.();
        this.deps.onOpenLatexNode(toolEv.latexId);
        return;
      }
      this._lastLatexTap = { id: toolEv.latexId, time: now, sx, sy };
    } else if (!toolEv.latexId) {
      this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
    }

    this._primaryPointerId = e.pointerId;
    try {
      this.stageEl.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors on synthetic events
    }
    this.getActiveTool()?.onPointerDown?.(toolEv);
  }

  /** @param {PointerEvent} e */
  _onPointerMove(e) {
    const rect = this.stageEl.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Broadcast live cursor position to remote peers (skip idle touch events to save mobile CPU)
    if (
      (e.pointerType !== 'touch' || this._primaryPointerId !== null) &&
      !this.deps.isModalOrEditorOpen() &&
      sx >= 0 &&
      sy >= 0 &&
      sx <= rect.width &&
      sy <= rect.height
    ) {
      const world = this.deps.viewport.screenToWorld(sx, sy);
      this.deps.onCursorMove(world.x, world.y);
    }

    if (this._pointers.has(e.pointerId)) {
      this._pointers.set(e.pointerId, { x: sx, y: sy });
    }

    if (this._isPinching && this._pointers.size === 2) {
      const pts = Array.from(this._pointers.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const mid = {
        x: (pts[0].x + pts[1].x) * 0.5,
        y: (pts[0].y + pts[1].y) * 0.5,
      };
      const dx = mid.x - this._lastPinchMid.x;
      const dy = mid.y - this._lastPinchMid.y;
      this.deps.viewport.panBy(dx, dy);
      if (this._lastPinchDist > 4 && dist > 4) {
        this.deps.viewport.zoomAt(dist / this._lastPinchDist, mid.x, mid.y);
      }
      this._lastPinchDist = dist;
      this._lastPinchMid = mid;
      return;
    }

    if (this._tempPanning && e.pointerId === this._tempPanPointerId) {
      this.deps.viewport.panBy(sx - this._tempPanLast.x, sy - this._tempPanLast.y);
      this._tempPanLast = { x: sx, y: sy };
      return;
    }

    if (this._primaryPointerId === e.pointerId) {
      // If pointer dragged significantly, it wasn't a tap — clear pending double-tap state
      if (
        this._lastLatexTap.id &&
        Math.hypot(sx - this._lastLatexTap.sx, sy - this._lastLatexTap.sy) >= 10
      ) {
        this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
      }
      this.getActiveTool()?.onPointerMove?.(this._makeToolEvent(e));
    }
  }

  /** @param {PointerEvent} e */
  _onPointerUp(e) {
    this._pointers.delete(e.pointerId);

    if (this._isPinching) {
      if (this._pointers.size < 2) {
        this._isPinching = false;
      }
      return;
    }

    if (this._tempPanning && e.pointerId === this._tempPanPointerId) {
      this._tempPanning = false;
      this._tempPanPointerId = null;
      this._updateCursor();
      return;
    }

    if (this._primaryPointerId === e.pointerId) {
      this._primaryPointerId = null;
      if (e.type === 'pointercancel') {
        this.getActiveTool()?.onCancel?.();
      } else {
        this.getActiveTool()?.onPointerUp?.(this._makeToolEvent(e));
      }
    }
  }

  /** @param {WheelEvent} e */
  _onWheel(e) {
    if (this.deps.isModalOrEditorOpen() || this._isPinching) return;
    e.preventDefault();

    const rect = this.stageEl.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Normalize line-mode (Firefox/Linux mice) and page-mode wheel deltas to CSS pixels
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 33;
      dy *= 33;
    } else if (e.deltaMode === 2) {
      dx *= Math.max(300, rect.width * 0.85);
      dy *= Math.max(300, rect.height * 0.85);
    }

    // 1. Ctrl/Cmd + Wheel or Trackpad Pinch (synthesized ctrlKey) => focal-point zoom
    if (e.ctrlKey || e.metaKey) {
      const isNotchedWheel = e.deltaMode !== 0 || (Math.abs(dy) >= 48 && Number.isInteger(e.deltaY));
      const intensity = isNotchedWheel ? 0.0018 : 0.008;
      const clampedDy = Math.max(-240, Math.min(240, dy));
      const factor = Math.exp(-clampedDy * intensity);
      this.deps.viewport.zoomAt(factor, sx, sy);
      return;
    }

    // Cap per-event scroll magnitude against erratic HID spikes
    const maxPan = Math.max(300, rect.height * 0.85);
    const panDx = Math.max(-maxPan, Math.min(maxPan, dx));
    const panDy = Math.max(-maxPan, Math.min(maxPan, dy));

    // 2. Shift + Wheel => horizontal pan (respecting notebook soft bounds if active)
    if (e.shiftKey) {
      const horiz = Math.abs(panDx) >= Math.abs(panDy) ? panDx : panDy;
      const nb = this.deps.getNotebookScrollDelta?.(-horiz, 0);
      if (nb) {
        if (nb.dx !== 0) this.deps.viewport.panBy(nb.dx, 0);
      } else {
        this.deps.viewport.panBy(-horiz, 0);
      }
      return;
    }

    // 3. Notebook Mode => scroll pages smoothly (vertical + zoomed horizontal)
    const nbDelta = this.deps.getNotebookScrollDelta?.(-panDx, -panDy);
    if (nbDelta) {
      if (nbDelta.dx !== 0 || nbDelta.dy !== 0) {
        this.deps.viewport.panBy(nbDelta.dx, nbDelta.dy);
      }
      return;
    }

    // 4. Infinite Canvas => focal-point zoom around cursor
    const clampedDy = Math.max(-240, Math.min(240, dy));
    const factor = Math.exp(-clampedDy * 0.0018);
    this.deps.viewport.zoomAt(factor, sx, sy);
  }

  /** @param {MouseEvent} e */
  _onDoubleClick(e) {
    if (this.deps.isModalOrEditorOpen()) return;
    if (this.activeToolId === 'eraser' || this.activeToolId === 'latex') return;
    const rect = this.stageEl.getBoundingClientRect();
    const world = this.deps.viewport.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    if (this.activeToolId === 'select' && this.deps.isNearSelectedHandle?.(world.x, world.y)) {
      return;
    }
    const target = /** @type {Element | null} */ (e.target instanceof Element ? e.target : null);
    if (target && (target.closest('.latex-resize-handle') || target.closest('.latex-width-handle'))) {
      return;
    }
    const latexEl = /** @type {HTMLElement | null} */ (target ? target.closest('.latex-node') : null);
    const latexId =
      (latexEl && latexEl.dataset.id) ||
      this.deps.hitTestLatex?.(world.x, world.y) ||
      null;
    if (latexId) {
      e.preventDefault();
      this._lastLatexTap = { id: null, time: 0, sx: 0, sy: 0 };
      this.getActiveTool()?.cancelTapDot?.();
      this.deps.onOpenLatexNode(latexId);
    }
  }

  /** @param {KeyboardEvent} e */
  _onKeyDown(e) {
    if (e.defaultPrevented || this.deps.isModalOrEditorOpen()) return;
    const activeEl = document.activeElement;
    const tag = activeEl?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || activeEl?.isContentEditable) {
      return;
    }
    const isInteractiveFocus = Boolean(activeEl && activeEl.closest('button, a, select, [role="button"]'));

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.code === 'Space') {
      if (isInteractiveFocus) return;
      e.preventDefault();
      if (!e.repeat) {
        this._spaceDown = true;
        this._updateCursor();
      }
      return;
    }

    // Hebrew and other layouts can report a non-ASCII character for Z/Y.
    // Keep the typed letter authoritative on layouts such as QWERTZ.
    const usePhysicalKey = !e.altKey && key.length === 1 && key.charCodeAt(0) > 127;
    if (mod && (key === 'z' || (usePhysicalKey && e.code === 'KeyZ'))) {
      e.preventDefault();
      const active = /** @type {any} */ (this.getActiveTool());
      if (!e.shiftKey && active?.undoLastInkStroke?.()) {
        return;
      }
      if (e.shiftKey) {
        this.deps.history.redo();
      } else {
        this.deps.history.undo();
      }
      return;
    }

    if (mod && (key === 'y' || (usePhysicalKey && e.code === 'KeyY'))) {
      e.preventDefault();
      this.deps.history.redo();
      return;
    }

    if (mod && (e.key === '+' || e.key === '=')) {
      e.preventDefault();
      this._zoomCenter(1.2);
      return;
    }

    if (mod && (e.key === '-' || e.key === '_')) {
      e.preventDefault();
      this._zoomCenter(1 / 1.2);
      return;
    }

    if (mod && key === '0') {
      e.preventDefault();
      if (this.deps.onResetView) this.deps.onResetView();
      else this.deps.viewport.reset();
      return;
    }

    if (e.key === 'PageUp' || (e.altKey && e.key === 'ArrowUp')) {
      e.preventDefault();
      this.deps.onPrevPage?.();
      return;
    }

    if (e.key === 'PageDown' || (e.altKey && e.key === 'ArrowDown')) {
      e.preventDefault();
      this.deps.onNextPage?.();
      return;
    }

    if (mod || e.altKey) return;

    if (key === 'p' || key === '1') this.setActiveTool('pen');
    else if (key === 'm') this.setActiveTool('mathink');
    else if (key === 'e' || key === '2') this.setActiveTool('eraser');
    else if (key === 'l' || key === '3' || e.key === '$') this.setActiveTool('latex');
    else if (key === 'v' || key === '4') this.setActiveTool('select');
    else if (key === 'h' || key === '5') this.setActiveTool('pan');
    else if (key === 'b') this.deps.onToggleTheme();
    else if (key === 'g') this.deps.onCyclePattern?.();
    else if (e.key === '?') this.deps.onOpenShortcuts?.();
    else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      this._zoomCenter(1.2);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      this._zoomCenter(1 / 1.2);
    } else if (key === '0') {
      if (this.deps.onResetView) this.deps.onResetView();
      else this.deps.viewport.reset();
    } else if (key === 'enter') {
      if (isInteractiveFocus) return;
      const active = /** @type {any} */ (this.getActiveTool());
      if (active?.hasActiveInk?.()) {
        e.preventDefault();
        active.commitCurrent();
      }
    } else if (key === 'escape') {
      if (!this.deps.onClosePopovers?.()) {
        const active = /** @type {any} */ (this.getActiveTool());
        if (active?.hasActiveInk?.()) {
          active.clearSession(true);
        } else {
          this.setSelectedId(null);
        }
      }
    } else if (key === 'delete' || key === 'backspace') {
      if (this.selectedId) {
        e.preventDefault();
        this.deps.onDeleteSelected();
      }
    }
  }

  /** @param {number} factor */
  _zoomCenter(factor) {
    const vp = this.deps.viewport;
    vp.zoomAt(factor, vp.stageWidth * 0.5, vp.stageHeight * 0.5);
  }

  /** @param {KeyboardEvent} e */
  _onKeyUp(e) {
    if (e.code === 'Space') {
      this._spaceDown = false;
      this._updateCursor();
    }
  }
}
