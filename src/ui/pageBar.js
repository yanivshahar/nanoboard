import {
  MAX_PAGES,
  getNearestPageIndex,
  getPageRect,
  isNotebookLayout,
} from '../model/notebook.js?v=17';

const ICONS = {
  prev: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`,
  next: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`,
  caret: `<svg viewBox="0 0 24 24" style="width:12px;height:12px" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>`,
};

/**
 * Floating notebook page navigator (`#page-bar`) + screen-projected on-canvas `+ Add page` affordance.
 * Automatically hides in Infinite Canvas mode and tracks the active page as the user pans/zooms.
 */
export class PageBarUI {
  /**
   * @param {HTMLElement} barEl
   * @param {HTMLElement} overlayLayerEl
   * @param {{
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   *   viewport: import('../core/viewport.js').Viewport,
   *   getConfig: () => import('../model/types.js').BoardConfig,
   *   onSelectPage: (index: number) => void,
   *   onAddPage: () => void,
   *   onRemoveLastPage: () => void,
   *   onFitPage: () => void,
   * }} deps
   */
  constructor(barEl, overlayLayerEl, deps) {
    this.barEl = barEl;
    this.overlayLayerEl = overlayLayerEl;
    this.deps = deps;

    this._popoverOpen = false;
    this._currentPageIndex = 0;
    this._lastIndicatorKey = '';

    this._build();
    this._bindEvents();
    this.sync();
  }

  getCurrentPageIndex() {
    return this._currentPageIndex;
  }

  closePopover() {
    if (!this._popoverOpen) return false;
    this._popoverOpen = false;
    this._popoverEl.classList.add('hidden');
    this._indicatorBtn.setAttribute('aria-expanded', 'false');
    return true;
  }

  _build() {
    this.barEl.innerHTML = '';

    this._prevBtn = document.createElement('button');
    this._prevBtn.type = 'button';
    this._prevBtn.className = 'icon-btn page-bar-btn';
    this._prevBtn.title = 'Previous page (PageUp)';
    this._prevBtn.setAttribute('aria-label', 'Previous page');
    this._prevBtn.innerHTML = ICONS.prev;
    this._prevBtn.addEventListener('click', () => {
      if (this._currentPageIndex > 0) {
        this.deps.onSelectPage(this._currentPageIndex - 1);
      }
    });

    const wrap = document.createElement('div');
    wrap.className = 'page-popover-wrap';
    this._wrapEl = wrap;

    this._indicatorBtn = document.createElement('button');
    this._indicatorBtn.type = 'button';
    this._indicatorBtn.className = 'icon-btn page-indicator-btn';
    this._indicatorBtn.title = 'Jump to page or manage pages';
    this._indicatorBtn.setAttribute('aria-haspopup', 'true');
    this._indicatorBtn.setAttribute('aria-expanded', 'false');
    this._indicatorBtn.innerHTML = `<span class="page-prefix">Page </span><span class="page-num">1 / 1</span>${ICONS.caret}`;
    this._pageNumEl = /** @type {HTMLElement} */ (this._indicatorBtn.querySelector('.page-num'));
    this._indicatorBtn.addEventListener('click', () => this._togglePopover());

    this._popoverEl = document.createElement('div');
    this._popoverEl.className = 'page-popover hidden';

    wrap.appendChild(this._indicatorBtn);
    wrap.appendChild(this._popoverEl);

    this._nextBtn = document.createElement('button');
    this._nextBtn.type = 'button';
    this._nextBtn.className = 'icon-btn page-bar-btn';
    this._nextBtn.title = 'Next page (PageDown)';
    this._nextBtn.setAttribute('aria-label', 'Next page');
    this._nextBtn.innerHTML = ICONS.next;
    this._nextBtn.addEventListener('click', () => {
      const cfg = this.deps.getConfig();
      if (this._currentPageIndex < cfg.pageCount - 1) {
        this.deps.onSelectPage(this._currentPageIndex + 1);
      }
    });

    const div = document.createElement('div');
    div.className = 'toolbar-divider';
    div.style.height = '18px';

    this._addBtn = document.createElement('button');
    this._addBtn.type = 'button';
    this._addBtn.className = 'icon-btn page-bar-btn';
    this._addBtn.title = 'Add page';
    this._addBtn.setAttribute('aria-label', 'Add page');
    this._addBtn.innerHTML = ICONS.plus;
    this._addBtn.addEventListener('click', () => this.deps.onAddPage());

    this.barEl.appendChild(this._prevBtn);
    this.barEl.appendChild(wrap);
    this.barEl.appendChild(this._nextBtn);
    this.barEl.appendChild(div);
    this.barEl.appendChild(this._addBtn);

    // On-canvas screen-projected "+ Add page" ghost button below the last sheet
    this.overlayLayerEl.innerHTML = '';
    this._canvasAddBtn = document.createElement('button');
    this._canvasAddBtn.type = 'button';
    this._canvasAddBtn.className = 'canvas-add-page-btn hidden';
    this._canvasAddBtn.innerHTML = `${ICONS.plus}<span>Add page</span>`;
    this._canvasAddBtn.addEventListener('click', () => this.deps.onAddPage());
    this.overlayLayerEl.appendChild(this._canvasAddBtn);

    document.addEventListener('click', (e) => {
      const target = /** @type {Node} */ (e.target);
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (this._popoverOpen && !this._wrapEl.contains(target) && !path.includes(this._wrapEl)) {
        this.closePopover();
      }
    });
  }

  _bindEvents() {
    this.deps.bus.on('config:change', () => this.sync());
    this.deps.bus.on('viewport:change', () => this.syncViewport());
  }

  _togglePopover() {
    if (this._popoverOpen) {
      this.closePopover();
    } else {
      this._renderPopover();
      this._popoverEl.classList.remove('hidden');
      this._indicatorBtn.setAttribute('aria-expanded', 'true');
      this._popoverOpen = true;
    }
  }

  _renderPopover() {
    const cfg = this.deps.getConfig();
    this._popoverEl.innerHTML = '';

    for (let i = 0; i < cfg.pageCount; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.pageIndex = String(i);
      btn.className = `page-popover-item${i === this._currentPageIndex ? ' is-active' : ''}`;
      btn.innerHTML = `<span>Page ${i + 1}</span>${i === this._currentPageIndex ? '<span class="kbd-hint">Current</span>' : ''}`;
      btn.addEventListener('click', () => {
        this.closePopover();
        this.deps.onSelectPage(i);
      });
      this._popoverEl.appendChild(btn);
    }

    const sep = document.createElement('div');
    sep.className = 'dropdown-sep';
    this._popoverEl.appendChild(sep);

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'dropdown-item';
    fitBtn.innerHTML = `<span>Fit page to view</span><span class="kbd-hint">0</span>`;
    fitBtn.addEventListener('click', () => {
      this.closePopover();
      this.deps.onFitPage();
    });
    this._popoverEl.appendChild(fitBtn);

    if (cfg.pageCount > 1) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'dropdown-item danger';
      rmBtn.innerHTML = `<span>Remove Page ${cfg.pageCount}</span>`;
      rmBtn.addEventListener('click', () => {
        this.closePopover();
        this.deps.onRemoveLastPage();
      });
      this._popoverEl.appendChild(rmBtn);
    }
  }

  sync() {
    const cfg = this.deps.getConfig();
    if (!isNotebookLayout(cfg.layout)) {
      this.closePopover();
      this.barEl.classList.add('hidden');
      this._canvasAddBtn.classList.add('hidden');
      return;
    }

    this.barEl.classList.remove('hidden');
    this.syncViewport();
    if (this._popoverOpen) {
      this._renderPopover();
    }
  }

  syncViewport() {
    const cfg = this.deps.getConfig();
    if (!isNotebookLayout(cfg.layout)) return;

    const vp = this.deps.viewport;
    const centerWorld = vp.screenToWorld(vp.stageWidth * 0.5, vp.stageHeight * 0.45);
    this._currentPageIndex = getNearestPageIndex(cfg.layout, cfg.pageCount, centerWorld.y, cfg.orientation);

    const indicatorKey = `${this._currentPageIndex}/${cfg.pageCount}`;
    if (this._lastIndicatorKey !== indicatorKey) {
      this._lastIndicatorKey = indicatorKey;
      const numText = `${this._currentPageIndex + 1} / ${cfg.pageCount}`;
      this._pageNumEl.textContent = numText;
      this._indicatorBtn.setAttribute(
        'aria-label',
        `Page ${this._currentPageIndex + 1} of ${cfg.pageCount}, open page menu`
      );
      this._prevBtn.disabled = this._currentPageIndex <= 0;
      this._nextBtn.disabled = this._currentPageIndex >= cfg.pageCount - 1;
      this._addBtn.disabled = cfg.pageCount >= MAX_PAGES;

      // Update active page highlight in-place if popover is open (preserves scroll position)
      if (this._popoverOpen) {
        const items = this._popoverEl.querySelectorAll('.page-popover-item');
        for (const el of items) {
          const idx = Number(/** @type {HTMLElement} */ (el).dataset.pageIndex);
          const isActive = idx === this._currentPageIndex;
          el.classList.toggle('is-active', isActive);
          const hint = el.querySelector('.kbd-hint');
          if (isActive && !hint) {
            const span = document.createElement('span');
            span.className = 'kbd-hint';
            span.textContent = 'Current';
            el.appendChild(span);
          } else if (!isActive && hint) {
            hint.remove();
          }
        }
      }
    }

    // Position screen-projected "+ Add page" ghost pill below the last page
    const lastRect = getPageRect(cfg.layout, cfg.pageCount - 1, cfg.orientation);
    if (!lastRect || cfg.pageCount >= MAX_PAGES) {
      this._canvasAddBtn.classList.add('hidden');
      return;
    }

    const pt = vp.worldToScreen(0, lastRect.bottom);
    const screenY = pt.y + 18;
    const topMin = vp.stageWidth <= 720 ? 54 : 62;
    const bottomMax = vp.stageHeight - (vp.stageWidth <= 1240 ? 142 : 98);
    const onScreen =
      pt.x >= -120 &&
      pt.x <= vp.stageWidth + 120 &&
      screenY >= topMin &&
      screenY <= bottomMax;

    if (!onScreen) {
      this._canvasAddBtn.classList.add('hidden');
      return;
    }

    this._canvasAddBtn.classList.remove('hidden');
    this._canvasAddBtn.style.transform = `translate(${Math.round(pt.x)}px, ${Math.round(screenY)}px) translateX(-50%)`;
  }
}
