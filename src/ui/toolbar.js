import {
  PALETTE_KEYS,
  PALETTE_LABELS,
  STROKE_SIZE_KEYS,
  THEME_LABELS,
  nextTheme,
  resolveColor,
} from '../model/palette.js?v=14';
import { MIN_SCALE, MAX_SCALE } from '../core/viewport.js?v=17';
import { isNotebookLayout } from '../model/notebook.js?v=17';

const TOOL_ICONS = {
  pen: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`,
  mathink: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4a2.4 2.4 0 1 1 3.4 3.4L7.5 18.3 3 20l1.7-4.5Z"/><path d="M18 14v5"/><path d="M15.5 16.5h5"/></svg>`,
  eraser: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>`,
  latex: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 4H6l7 8-7 8h12"/></svg>`,
  select: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 4 7 17 2.5-6.5L20 12Z"/></svg>`,
  pan: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>`,
  undo: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`,
  redo: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"/></svg>`,
  whiteboard: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`,
  yellow: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M8 8h8"/><path d="M8 12h8"/><path d="M8 16h5"/></svg>`,
  blackboard: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  zoomOut: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>`,
  zoomIn: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
};

const SIZE_DOT_PX = { sm: 4, md: 7, lg: 11 };
const TRIGGER_DOT_PX = { sm: 7, md: 11, lg: 15 };
const SIZE_LABELS = { sm: 'Thin', md: 'Med', lg: 'Bold' };

/**
 * Floating responsive toolbar + contextual selection action bar + mobile upward Style popover.
 * On desktop (>720px), displays tools, colors, sizes, undo/redo, surface toggle, and zoom stepper inline.
 * On mobile (<=720px), collapses colors & stroke sizes into a live Style button + upward popover
 * and hides the redundant Surface toggle (already in Paper popover) so the bar fits in one row with zero scroll.
 */
export class ToolbarUI {
  /**
   * @param {HTMLElement} toolbarEl
   * @param {HTMLElement} selectionBarEl
   * @param {HTMLElement | null} stylePopoverEl
   * @param {{
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   *   tools: import('../tools/toolRegistry.js').ToolRegistry,
   *   history: import('../core/history.js').HistoryManager,
   *   viewport: import('../core/viewport.js').Viewport,
   *   state: import('../core/state.js').BoardState,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getConfig?: () => import('../model/types.js').BoardConfig,
   *   onToggleTheme: () => void,
   *   onResetView?: () => void,
   *   onOpenPopover?: () => void,
   *   onEditSelected: () => void,
   *   onDuplicateSelected: () => void,
   *   onDeleteSelected: () => void,
   *   onRecolorSelected: (color: import('../model/types.js').PaletteKey) => void,
   * }} deps
   */
  constructor(toolbarEl, selectionBarEl, stylePopoverEl, deps) {
    this.toolbarEl = toolbarEl;
    this.selectionBarEl = selectionBarEl;
    this.stylePopoverEl = stylePopoverEl;
    this.deps = deps;

    this._styleOpen = false;
    /** @type {Map<string, HTMLButtonElement[]>} */
    this._colorButtons = new Map();
    /** @type {Map<string, HTMLButtonElement[]>} */
    this._sizeButtons = new Map();

    this._buildToolbar();
    this._buildStylePopover();
    this._bindEvents();
    this.sync();
  }

  closePopover() {
    if (!this._styleOpen) return false;
    this._styleOpen = false;
    this.stylePopoverEl?.classList.add('hidden');
    this._styleBtn?.classList.remove('is-active');
    this._styleBtn?.setAttribute('aria-expanded', 'false');
    return true;
  }

  _toggleStylePopover() {
    if (!this.stylePopoverEl) return;
    if (this._styleOpen) {
      this.closePopover();
    } else {
      this.deps.onOpenPopover?.();
      this._styleOpen = true;
      this.stylePopoverEl.classList.remove('hidden');
      this._styleBtn.classList.add('is-active');
      this._styleBtn.setAttribute('aria-expanded', 'true');
    }
  }

  /** @param {string} key @param {HTMLButtonElement} btn */
  _trackColorBtn(key, btn) {
    const list = this._colorButtons.get(key) || [];
    list.push(btn);
    this._colorButtons.set(key, list);
  }

  /** @param {string} size @param {HTMLButtonElement} btn */
  _trackSizeBtn(size, btn) {
    const list = this._sizeButtons.get(size) || [];
    list.push(btn);
    this._sizeButtons.set(size, list);
  }

  _buildToolbar() {
    const el = this.toolbarEl;
    el.innerHTML = '';

    // 1. Tool buttons (always visible)
    const toolGroup = document.createElement('div');
    toolGroup.className = 'toolbar-group toolbar-tools';
    this._toolButtons = new Map();

    for (const tool of this.deps.tools.tools.values()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn';
      btn.dataset.tool = tool.id;
      btn.title = `${tool.label}${tool.shortcut ? ` (${tool.shortcut})` : ''}`;
      btn.setAttribute('aria-label', btn.title);
      btn.innerHTML = TOOL_ICONS[tool.id] || tool.label;
      btn.addEventListener('click', () => {
        this.closePopover();
        this.deps.tools.setActiveTool(tool.id);
      });
      toolGroup.appendChild(btn);
      this._toolButtons.set(tool.id, btn);
    }
    el.appendChild(toolGroup);
    el.appendChild(this._divider());

    // 2a. Mobile-only live Style trigger button (shows active color + thickness dot)
    this._styleBtn = document.createElement('button');
    this._styleBtn.type = 'button';
    this._styleBtn.className = 'icon-btn style-trigger-btn';
    this._styleBtn.title = 'Ink color & stroke size';
    this._styleBtn.setAttribute('aria-haspopup', 'true');
    this._styleBtn.setAttribute('aria-expanded', 'false');
    this._styleBtn.setAttribute('aria-controls', 'style-popover');
    this._styleBtn.innerHTML = `<span class="style-trigger-ring" aria-hidden="true"><span class="style-trigger-dot"></span></span>`;
    this._styleDotEl = /** @type {HTMLElement} */ (this._styleBtn.querySelector('.style-trigger-dot'));
    this._styleBtn.addEventListener('click', () => this._toggleStylePopover());
    el.appendChild(this._styleBtn);

    // 2b. Desktop-only inline semantic color swatches
    const colorGroup = document.createElement('div');
    colorGroup.className = 'toolbar-group toolbar-colors';
    colorGroup.style.gap = '5px';
    colorGroup.style.padding = '0 3px';

    for (const key of PALETTE_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'color-swatch';
      btn.dataset.color = key;
      btn.title = PALETTE_LABELS[key];
      btn.setAttribute('aria-label', PALETTE_LABELS[key]);
      btn.addEventListener('click', () => this.deps.tools.setColor(key));
      colorGroup.appendChild(btn);
      this._trackColorBtn(key, btn);
    }
    el.appendChild(colorGroup);
    el.appendChild(this._divider('desktop-only'));

    // 3. Desktop-only inline stroke sizes
    const sizeGroup = document.createElement('div');
    sizeGroup.className = 'toolbar-group toolbar-sizes';

    for (const size of STROKE_SIZE_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn size-btn';
      btn.dataset.size = size;
      btn.title = `Stroke size: ${SIZE_LABELS[size]}`;
      btn.setAttribute('aria-label', btn.title);
      const px = SIZE_DOT_PX[size];
      btn.innerHTML = `<span class="size-dot" style="width:${px}px;height:${px}px" aria-hidden="true"></span>`;
      btn.addEventListener('click', () => this.deps.tools.setSize(size));
      sizeGroup.appendChild(btn);
      this._trackSizeBtn(size, btn);
    }
    el.appendChild(sizeGroup);
    el.appendChild(this._divider());

    // 4. Undo / Redo (always visible)
    const historyGroup = document.createElement('div');
    historyGroup.className = 'toolbar-group toolbar-history';

    this._undoBtn = document.createElement('button');
    this._undoBtn.type = 'button';
    this._undoBtn.className = 'icon-btn';
    this._undoBtn.title = 'Undo (Ctrl+Z)';
    this._undoBtn.setAttribute('aria-label', 'Undo');
    this._undoBtn.innerHTML = TOOL_ICONS.undo;
    this._undoBtn.addEventListener('click', () => {
      this.closePopover();
      this.deps.history.undo();
    });

    this._redoBtn = document.createElement('button');
    this._redoBtn.type = 'button';
    this._redoBtn.className = 'icon-btn';
    this._redoBtn.title = 'Redo (Ctrl+Shift+Z)';
    this._redoBtn.setAttribute('aria-label', 'Redo');
    this._redoBtn.innerHTML = TOOL_ICONS.redo;
    this._redoBtn.addEventListener('click', () => {
      this.closePopover();
      this.deps.history.redo();
    });

    historyGroup.appendChild(this._undoBtn);
    historyGroup.appendChild(this._redoBtn);
    el.appendChild(historyGroup);
    el.appendChild(this._divider('desktop-only'));

    // 5. Desktop-only Surface toggle + Zoom stepper (mobile uses Paper popover & pinch-zoom)
    const viewGroup = document.createElement('div');
    viewGroup.className = 'toolbar-group toolbar-view';

    this._themeBtn = document.createElement('button');
    this._themeBtn.type = 'button';
    this._themeBtn.className = 'icon-btn';
    this._themeBtn.title = 'Cycle surface (B)';
    this._themeBtn.setAttribute('aria-label', 'Cycle board surface');
    this._themeBtn.addEventListener('click', () => this.deps.onToggleTheme());

    const zoomStepper = document.createElement('div');
    zoomStepper.className = 'zoom-stepper';

    this._zoomOutBtn = document.createElement('button');
    this._zoomOutBtn.type = 'button';
    this._zoomOutBtn.className = 'icon-btn zoom-step-btn';
    this._zoomOutBtn.title = 'Zoom out (-)';
    this._zoomOutBtn.setAttribute('aria-label', 'Zoom out');
    this._zoomOutBtn.innerHTML = TOOL_ICONS.zoomOut;
    this._zoomOutBtn.addEventListener('click', () => {
      const vp = this.deps.viewport;
      vp.zoomAt(1 / 1.2, vp.stageWidth * 0.5, vp.stageHeight * 0.5);
    });

    this._zoomBtn = document.createElement('button');
    this._zoomBtn.type = 'button';
    this._zoomBtn.className = 'icon-btn zoom-btn';
    this._zoomBtn.title = 'Reset / fit view (0)';
    this._zoomBtn.setAttribute('aria-label', 'Reset or fit view');
    this._zoomBtn.addEventListener('click', () => {
      if (this.deps.onResetView) this.deps.onResetView();
      else this.deps.viewport.reset();
    });

    this._zoomInBtn = document.createElement('button');
    this._zoomInBtn.type = 'button';
    this._zoomInBtn.className = 'icon-btn zoom-step-btn';
    this._zoomInBtn.title = 'Zoom in (+)';
    this._zoomInBtn.setAttribute('aria-label', 'Zoom in');
    this._zoomInBtn.innerHTML = TOOL_ICONS.zoomIn;
    this._zoomInBtn.addEventListener('click', () => {
      const vp = this.deps.viewport;
      vp.zoomAt(1.2, vp.stageWidth * 0.5, vp.stageHeight * 0.5);
    });

    zoomStepper.appendChild(this._zoomOutBtn);
    zoomStepper.appendChild(this._zoomBtn);
    zoomStepper.appendChild(this._zoomInBtn);

    viewGroup.appendChild(this._themeBtn);
    viewGroup.appendChild(zoomStepper);
    el.appendChild(viewGroup);
  }

  _buildStylePopover() {
    if (!this.stylePopoverEl) return;
    this.stylePopoverEl.innerHTML = '';

    // Row 1: 6 spacious 36x36px touch-friendly color swatches
    const colorsRow = document.createElement('div');
    colorsRow.className = 'style-popover-colors';
    colorsRow.setAttribute('role', 'group');
    colorsRow.setAttribute('aria-label', 'Ink color');

    for (const key of PALETTE_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'style-swatch-btn';
      btn.dataset.color = key;
      btn.title = PALETTE_LABELS[key];
      btn.setAttribute('aria-label', PALETTE_LABELS[key]);
      btn.innerHTML = `<span class="style-swatch-dot" aria-hidden="true"></span>`;
      btn.addEventListener('click', () => this.deps.tools.setColor(key));
      colorsRow.appendChild(btn);
      this._trackColorBtn(key, btn);
    }

    // Row 2: 3-column segmented Thin / Med / Bold stroke picker
    const sizesRow = document.createElement('div');
    sizesRow.className = 'seg-control';
    sizesRow.setAttribute('role', 'group');
    sizesRow.setAttribute('aria-label', 'Stroke size');

    for (const size of STROKE_SIZE_KEYS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.dataset.size = size;
      btn.title = `Stroke size: ${SIZE_LABELS[size]}`;
      const px = SIZE_DOT_PX[size];
      btn.innerHTML = `<span class="style-size-dot" style="width:${px}px;height:${px}px" aria-hidden="true"></span><span>${SIZE_LABELS[size]}</span>`;
      btn.addEventListener('click', () => this.deps.tools.setSize(size));
      sizesRow.appendChild(btn);
      this._trackSizeBtn(size, btn);
    }

    this.stylePopoverEl.appendChild(colorsRow);
    this.stylePopoverEl.appendChild(sizesRow);

    document.addEventListener('click', (e) => {
      if (!this._styleOpen) return;
      const target = /** @type {Node} */ (e.target);
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (
        !this._styleBtn.contains(target) &&
        !this.stylePopoverEl.contains(target) &&
        !path.includes(this._styleBtn) &&
        !path.includes(this.stylePopoverEl)
      ) {
        this.closePopover();
      }
    });

    // Reset popover state if device rotates into desktop width (>720px)
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(max-width: 720px)');
      const onMqChange = (ev) => {
        if (!ev.matches) this.closePopover();
      };
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', onMqChange);
      }
    }
  }

  /** @param {string} [extraClass] */
  _divider(extraClass = '') {
    const d = document.createElement('div');
    d.className = extraClass ? `toolbar-divider ${extraClass}` : 'toolbar-divider';
    return d;
  }

  _bindEvents() {
    this.deps.bus.on('tool:change', () => this.sync());
    this.deps.bus.on('style:change', () => this.sync());
    this.deps.bus.on('history:change', () => this.sync());
    this.deps.bus.on('theme:change', () => {
      this.sync();
      this._renderSelectionBar();
    });
    this.deps.bus.on('viewport:change', () => this._syncZoom());
    this.deps.bus.on('config:change', () => this._syncZoom());
    this.deps.bus.on('selection:change', () => this._renderSelectionBar());
    this.deps.bus.on('state:change', () => {
      if (this.deps.tools.selectedId) {
        const item = this.deps.state.get(this.deps.tools.selectedId);
        if (!item || item.deleted) {
          this.deps.tools.setSelectedId(null);
        } else {
          this._renderSelectionBar();
        }
      }
    });
  }

  sync() {
    const theme = this.deps.getTheme();
    const activeColor = this.deps.tools.activeColor;
    const activeSize = this.deps.tools.activeSize;
    const activeHex = resolveColor(activeColor, theme);

    for (const [id, btn] of this._toolButtons.entries()) {
      const active = id === this.deps.tools.activeToolId;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    for (const [key, btns] of this._colorButtons.entries()) {
      const active = key === activeColor;
      const hex = resolveColor(key, theme);
      for (const btn of btns) {
        btn.style.setProperty('--swatch-color', hex);
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    for (const [size, btns] of this._sizeButtons.entries()) {
      const active = size === activeSize;
      for (const btn of btns) {
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    if (this._styleBtn && this._styleDotEl) {
      const dotPx = TRIGGER_DOT_PX[activeSize] || TRIGGER_DOT_PX.md;
      this._styleBtn.style.setProperty('--swatch-color', activeHex);
      this._styleDotEl.style.width = `${dotPx}px`;
      this._styleDotEl.style.height = `${dotPx}px`;
      const styleLabel = `Ink style: ${PALETTE_LABELS[activeColor] || activeColor}, ${SIZE_LABELS[activeSize] || activeSize}`;
      this._styleBtn.title = styleLabel;
      this._styleBtn.setAttribute('aria-label', styleLabel);
    }

    if (this.stylePopoverEl) {
      this.stylePopoverEl.style.setProperty('--active-ink-color', activeHex);
    }

    this._undoBtn.disabled = !this.deps.history.canUndo();
    this._redoBtn.disabled = !this.deps.history.canRedo();

    const upcoming = nextTheme(theme);
    const label = `Surface: ${THEME_LABELS[theme]} — switch to ${THEME_LABELS[upcoming]}`;
    this._themeBtn.innerHTML = TOOL_ICONS[theme] || TOOL_ICONS.whiteboard;
    this._themeBtn.title = `${label} (B)`;
    this._themeBtn.setAttribute('aria-label', label);
    this._syncZoom();
  }

  _syncZoom() {
    const scale = this.deps.viewport.scale;
    const pct = Math.round(scale * 100);
    const isNb = isNotebookLayout(this.deps.getConfig?.().layout);
    this._zoomBtn.textContent = `${pct}%`;
    this._zoomBtn.title = isNb
      ? 'Fit page width (0) · Ctrl+Scroll or +/- to zoom'
      : 'Reset view (0) · Scroll or +/- to zoom';
    this._zoomBtn.setAttribute(
      'aria-label',
      isNb ? `Zoom ${pct}% — click to fit page width` : `Zoom ${pct}% — click to reset view`
    );
    this._zoomOutBtn.disabled = scale <= MIN_SCALE + 1e-4;
    this._zoomInBtn.disabled = scale >= MAX_SCALE - 1e-4;
  }

  _renderSelectionBar() {
    const id = this.deps.tools.selectedId;
    const item = id ? this.deps.state.get(id) : null;
    if (!item || item.deleted) {
      this.selectionBarEl.classList.add('hidden');
      this.selectionBarEl.innerHTML = '';
      return;
    }

    const theme = this.deps.getTheme();
    this.selectionBarEl.classList.remove('hidden');
    this.selectionBarEl.innerHTML = '';

    if (item.type === 'latex') {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'icon-btn';
      editBtn.title = 'Edit LaTeX';
      editBtn.setAttribute('aria-label', 'Edit LaTeX');
      editBtn.innerHTML = `${TOOL_ICONS.edit}<span class="selection-edit-label">Edit</span>`;
      editBtn.addEventListener('click', () => this.deps.onEditSelected());
      this.selectionBarEl.appendChild(editBtn);
      this.selectionBarEl.appendChild(this._divider());
    }

    // Color quick-swatches for selected item
    const swatches = document.createElement('div');
    swatches.className = 'toolbar-group';
    swatches.style.gap = '4px';
    swatches.style.padding = '0 3px';
    for (const key of PALETTE_KEYS) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'color-swatch';
      sw.style.width = '18px';
      sw.style.height = '18px';
      sw.style.setProperty('--swatch-color', resolveColor(key, theme));
      sw.classList.toggle('is-active', item.color === key);
      sw.title = PALETTE_LABELS[key];
      sw.setAttribute('aria-label', `Recolor ${PALETTE_LABELS[key]}`);
      sw.setAttribute('aria-pressed', item.color === key ? 'true' : 'false');
      sw.addEventListener('click', () => this.deps.onRecolorSelected(key));
      swatches.appendChild(sw);
    }
    this.selectionBarEl.appendChild(swatches);
    this.selectionBarEl.appendChild(this._divider());

    const dupBtn = document.createElement('button');
    dupBtn.type = 'button';
    dupBtn.className = 'icon-btn';
    dupBtn.title = 'Duplicate';
    dupBtn.setAttribute('aria-label', 'Duplicate selected item');
    dupBtn.innerHTML = TOOL_ICONS.copy;
    dupBtn.addEventListener('click', () => this.deps.onDuplicateSelected());
    this.selectionBarEl.appendChild(dupBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn danger';
    delBtn.title = 'Delete';
    delBtn.setAttribute('aria-label', 'Delete selected item');
    delBtn.innerHTML = TOOL_ICONS.trash;
    delBtn.addEventListener('click', () => this.deps.onDeleteSelected());
    this.selectionBarEl.appendChild(delBtn);
  }
}
