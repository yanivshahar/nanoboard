import { renderLatexContent } from '../model/latex.js?v=19';
import { resolveColor } from '../model/palette.js?v=14';
import { extractNeighborContext } from './mathAst.js?v=27';

const BAR_ICONS = {
  undo: `<svg viewBox="0 0 24 24"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`,
  clear: `<svg viewBox="0 0 24 24"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
  edit: `<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  check: `<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>`,
};

/**
 * Slim docked top bar (44px) for live Math Ink recognition:
 * - Fixed directly beneath `#room-bar` so it never jumps or covers `\int` limits.
 * - Shows live KaTeX preview (or muted previous chunk + bright live slot while appending).
 * - Always-visible top-3 compact chunk-only fix chips beneath the bar (also active right after commit).
 * - Responsive `Auto` pill (inline on desktop, bottom-right thumb zone on mobile) + mobile zoom pill.
 */
export class MathInkStripUI {
  /**
   * @param {HTMLElement} rootEl
   * @param {{
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getColor: () => import('../model/types.js').PaletteKey,
   *   getKatex: () => any,
   *   onResetView: () => void,
   *   autoCommit?: boolean,
   *   onSelectAlternative: (alt: { raw: string, chipDisplay?: string, display: string, commit: string }, idx: number) => void,
   *   onToggleAutoCommit: (next: boolean) => void,
   *   onUndoStroke: () => void,
   *   onClear: () => void,
   *   onEditRaw: () => void,
   *   onCommit: () => void,
   * }} deps
   */
  constructor(rootEl, deps) {
    this.rootEl = rootEl;
    this.deps = deps;

    this._visible = false;
    this._status = { state: 'idle', progress: 0, error: '', shortLabel: '' };
    this._displayLatex = '';
    this._alternatives = [];
    this._selectedIdx = 0;
    this._strokeCount = 0;
    this._canUndoClear = false;
    this._canUncommit = false;
    this._hasQuickFix = false;
    this._autoCommit = deps.autoCommit !== false;
    this._recognizing = false;
    this._nearCap = false;
    /** @type {{ prefix: string, chunkDisplay: string } | null} */
    this._appendContext = null;

    this._lastPreviewKey = '';
    this._lastAltsKey = '';

    this._buildDom();
  }

  _buildDom() {
    this.rootEl.className = 'ui-floating ink-bar-dock hidden';
    this.rootEl.setAttribute('role', 'region');
    this.rootEl.setAttribute('aria-label', 'Live handwritten math bar');

    this.rootEl.innerHTML = `
      <div class="ink-bar-row" id="ink-bar-row">
        <div class="ink-bar-preview" id="ink-preview">
          <span class="ink-strip-hint">Draw math…</span>
        </div>
        <div class="toolbar-divider"></div>
        <div class="ink-bar-actions">
          <button type="button" class="ink-icon-btn" id="ink-undo" title="Undo stroke (Ctrl+Z)" aria-label="Undo">${BAR_ICONS.undo}</button>
          <button type="button" class="ink-icon-btn ink-icon-danger" id="ink-clear" title="Clear ink (Esc — tap Undo to restore)" aria-label="Clear ink">${BAR_ICONS.clear}</button>
          <button type="button" class="ink-icon-btn" id="ink-edit" title="Edit raw LaTeX" aria-label="Edit raw LaTeX">${BAR_ICONS.edit}</button>
          <button type="button" class="ink-auto-pill" id="ink-auto" aria-pressed="${this._autoCommit ? 'true' : 'false'}" title="Auto-place on new line (toggle)">
            <span class="ink-auto-dot" aria-hidden="true"></span>
            <span>Auto</span>
          </button>
          <button type="button" class="ink-icon-btn ink-icon-primary" id="ink-place" title="Place equation (Enter)" aria-label="Place equation">${BAR_ICONS.check}</button>
        </div>
      </div>
      <div class="ink-alts-strip hidden" id="ink-alts" role="listbox" aria-label="Alternative interpretations"></div>
    `;

    // Compact bottom-left zoom capsule (mobile only via CSS)
    this._zoomPill = document.createElement('div');
    this._zoomPill.className = 'ui-floating ink-zoom-pill hidden';
    this._zoomPill.setAttribute('role', 'group');
    this._zoomPill.setAttribute('aria-label', 'Canvas zoom controls');
    this._zoomPill.innerHTML = `
      <button type="button" class="ink-zoom-step" id="ink-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
      <button type="button" class="ink-zoom-pct" id="ink-zoom-reset" title="Fit current page or reset zoom">100%</button>
      <button type="button" class="ink-zoom-step" id="ink-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
    `;
    document.body.appendChild(this._zoomPill);

    const stopPtr = (e) => e.stopPropagation();
    this.rootEl.addEventListener('pointerdown', stopPtr);
    this._zoomPill.addEventListener('pointerdown', stopPtr);

    this._barRowEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-bar-row'));
    this._previewEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-preview'));
    this._altsEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-alts'));
    this._undoBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-undo'));
    this._clearBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-clear'));
    this._editBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-edit'));
    this._autoBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-auto'));
    this._placeBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-place'));
    this._zoomPctBtn = /** @type {HTMLButtonElement} */ (this._zoomPill.querySelector('#ink-zoom-reset'));

    this._undoBtn.addEventListener('click', () => this.deps.onUndoStroke());
    this._clearBtn.addEventListener('click', () => this.deps.onClear());
    this._editBtn.addEventListener('click', () => this.deps.onEditRaw());
    this._placeBtn.addEventListener('click', () => this.deps.onCommit());
    this._autoBtn.addEventListener('click', () => {
      this._autoCommit = !this._autoCommit;
      this.deps.onToggleAutoCommit(this._autoCommit);
      this.render();
    });

    const zoomCenter = (factor) => {
      const cx = (this.deps.viewport.stageWidth || window.innerWidth) * 0.5;
      const cy = (this.deps.viewport.stageHeight || window.innerHeight) * 0.5;
      this.deps.viewport.zoomAt(factor, cx, cy);
    };
    this._zoomPill.querySelector('#ink-zoom-out').addEventListener('click', () => zoomCenter(0.8));
    this._zoomPill.querySelector('#ink-zoom-in').addEventListener('click', () => zoomCenter(1.25));
    this._zoomPctBtn.addEventListener('click', this.deps.onResetView);
  }

  show() {
    this._visible = true;
    this.rootEl.classList.remove('hidden');
    this._zoomPill.classList.remove('hidden');
    document.body.classList.add('math-ink-active');
    this.syncZoom();
    this.render();
  }

  hide() {
    this._visible = false;
    this.rootEl.classList.add('hidden');
    this._zoomPill.classList.add('hidden');
    document.body.classList.remove('math-ink-active');
  }

  isVisible() {
    return this._visible;
  }

  syncZoom() {
    if (!this._zoomPctBtn) return;
    this._zoomPctBtn.textContent = `${Math.round(this.deps.viewport.scale * 100)}%`;
  }

  /** @param {{ state: string, progress?: number, error?: string, shortLabel?: string }} info */
  setModelStatus(info) {
    this._status = {
      state: info.state || 'idle',
      progress: info.progress ?? 0,
      error: info.error || '',
      shortLabel: info.shortLabel || '',
    };
    if (this._visible) this.render();
  }

  /**
   * @param {{
   *   strokeCount?: number,
   *   canUndoClear?: boolean,
   *   canUncommit?: boolean,
   *   hasQuickFix?: boolean,
   *   appendContext?: { prefix: string, chunkDisplay: string } | null,
   *   autoCommit?: boolean,
   *   recognizing?: boolean,
   *   displayLatex?: string,
   *   alternatives?: Array<{ raw: string, chipDisplay?: string, display: string, commit: string, logProb?: number }>,
   *   selectedIdx?: number,
   *   nearCap?: boolean,
   * }} patch
   */
  update(patch) {
    if (typeof patch.strokeCount === 'number') this._strokeCount = patch.strokeCount;
    if (typeof patch.canUndoClear === 'boolean') this._canUndoClear = patch.canUndoClear;
    if (typeof patch.canUncommit === 'boolean') this._canUncommit = patch.canUncommit;
    if (typeof patch.hasQuickFix === 'boolean') this._hasQuickFix = patch.hasQuickFix;
    if ('appendContext' in patch) this._appendContext = patch.appendContext || null;
    if (typeof patch.autoCommit === 'boolean') this._autoCommit = patch.autoCommit;
    if (typeof patch.recognizing === 'boolean') this._recognizing = patch.recognizing;
    if (typeof patch.displayLatex === 'string') this._displayLatex = patch.displayLatex;
    if (Array.isArray(patch.alternatives)) this._alternatives = patch.alternatives;
    if (typeof patch.selectedIdx === 'number') this._selectedIdx = patch.selectedIdx;
    if (typeof patch.nearCap === 'boolean') this._nearCap = patch.nearCap;
    if (this._visible) this.render();
  }

  render() {
    const katex = this.deps.getKatex();
    const theme = this.deps.getTheme();
    const previewColor = this._appendContext?.color || this.deps.getColor();
    this._previewEl.style.color = resolveColor(previewColor, theme);

    const isAppending = Boolean(this._appendContext);
    if (isAppending) {
      this._renderAppendPreview(katex);
    } else {
      this._renderLivePreview(katex);
    }

    this._previewEl.classList.toggle('is-recognizing', this._recognizing && this._status.state === 'ready');
    this._barRowEl.classList.toggle('is-continuing', isAppending);
    this._barRowEl.classList.toggle('is-quick-fix', !isAppending && this._hasQuickFix && this._strokeCount === 0);

    this._syncAltsStrip(katex);

    this._autoBtn.classList.toggle('is-on', this._autoCommit);
    this._autoBtn.setAttribute('aria-pressed', this._autoCommit ? 'true' : 'false');
    this._autoBtn.title = this._autoCommit
      ? 'Auto-place on new line: ON (tap to switch to manual ✓)'
      : 'Auto-place on new line: OFF (manual ✓ only)';

    const hasStrokes = this._strokeCount > 0;
    const hasLatex = Boolean(this._displayLatex.trim());
    const canUndo = hasStrokes || this._canUndoClear || this._canUncommit;
    this._undoBtn.disabled = !canUndo;
    this._undoBtn.title =
      !hasStrokes && !this._canUndoClear && this._canUncommit
        ? 'Uncommit back to ink (Ctrl+Z)'
        : 'Undo stroke (Ctrl+Z)';

    this._clearBtn.disabled = !hasStrokes;
    this._editBtn.disabled = !hasLatex && !hasStrokes;
    this._placeBtn.disabled = !hasStrokes || (!hasLatex && !this._recognizing);
    this._placeBtn.classList.toggle('is-near-cap', this._nearCap && hasStrokes && hasLatex);
  }

  _renderLivePreview(katex) {
    const pct = Math.round((this._status.progress || 0) * 100);
    const label = this._status.shortLabel ? `${this._status.shortLabel} ` : '';
    const key = `live|${Boolean(katex)}|${this._status.state}|${this._status.state === 'loading' ? `${label}${pct}` : ''}|${this._status.error}|${this._strokeCount > 0 ? 1 : 0}|${this._recognizing ? 1 : 0}|${this._displayLatex}`;
    if (key === this._lastPreviewKey) return;
    this._lastPreviewKey = key;

    if (this._status.state === 'error') {
      this._previewEl.innerHTML = `<span class="ink-strip-error">Model error: ${this._escape(this._status.error)}</span>`;
    } else if (this._status.state === 'loading') {
      const loadingText = this._status.shortLabel
        ? `Loading ${this._escape(this._status.shortLabel)}… ${pct}%`
        : `Loading math model… ${pct}%`;
      this._previewEl.innerHTML = `<span class="ink-strip-hint">${loadingText}</span>`;
    } else if (!this._displayLatex) {
      if (this._strokeCount > 0) {
        this._previewEl.innerHTML = this._recognizing
          ? `<span class="ink-strip-hint">Recognizing…</span>`
          : `<span class="ink-strip-hint">Couldn’t recognize — keep drawing or clear</span>`;
      } else {
        this._previewEl.innerHTML = `<span class="ink-strip-hint">Draw math…</span>`;
      }
    } else {
      const { html } = renderLatexContent(katex, this._displayLatex, 'math');
      this._previewEl.innerHTML = html;
      this._previewEl.scrollLeft = this._previewEl.scrollWidth;
    }
  }

  _renderAppendPreview(katex) {
    const ac = this._appendContext;
    if (!ac) return;
    const ctx = extractNeighborContext(ac.prefix, '');
    const key = `append|${Boolean(katex)}|${ctx.prevClipped ? 1 : 0}|${ctx.prevSnippet}|${this._recognizing ? 1 : 0}|${ac.chunkDisplay}`;
    if (key === this._lastPreviewKey) return;
    this._lastPreviewKey = key;

    const parts = [];
    if (ctx.prevSnippet) {
      const { html } = renderLatexContent(katex, ctx.prevSnippet, 'math');
      const dots = ctx.prevClipped ? '<span class="ink-splice-ellipsis">…</span>' : '';
      parts.push(`<span class="ink-splice-muted">${dots}${html}</span>`);
    }
    if (ac.chunkDisplay) {
      const { html } = renderLatexContent(katex, ac.chunkDisplay, 'math');
      parts.push(`<span class="ink-splice-slot">${html}</span>`);
    } else {
      const placeholder = this._recognizing || this._strokeCount === 0 ? '…' : '?';
      parts.push(`<span class="ink-splice-slot"><span class="ink-strip-hint">${placeholder}</span></span>`);
    }

    this._previewEl.innerHTML = `<span class="ink-splice-wrap">${parts.join('')}</span>`;
    this._previewEl.scrollLeft = this._previewEl.scrollWidth;
  }

  _syncAltsStrip(katex) {
    const show = this._alternatives.length > 1 && (this._strokeCount > 0 || this._hasQuickFix);
    this._altsEl.classList.toggle('hidden', !show);
    if (!show) {
      if (this._lastAltsKey !== '') {
        this._lastAltsKey = '';
        this._altsEl.innerHTML = '';
      }
      return;
    }

    const topAlts = this._alternatives.slice(0, 3);
    const altsKey = `alts|${Boolean(katex)}|${this._strokeCount > 0 ? 1 : 0}|${this._selectedIdx}|${topAlts.map((a) => a.chipDisplay || a.display).join('||')}`;
    if (altsKey === this._lastAltsKey) {
      this._altsEl.classList.toggle('hidden', this._altsEl.childElementCount <= 1);
      return;
    }
    this._lastAltsKey = altsKey;

    this._altsEl.innerHTML = '';
    for (let i = 0; i < topAlts.length; i++) {
      const alt = topAlts[i];
      const { html, error } = renderLatexContent(katex, alt.chipDisplay || alt.display, 'math');
      if (katex && error) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ink-alt-pill${i === this._selectedIdx ? ' is-active' : ''}`;
      btn.title = this._strokeCount > 0 ? 'Lock in & keep writing to append' : 'Switch to this choice';
      btn.innerHTML = html;
      btn.addEventListener('click', () => {
        this._selectedIdx = i;
        this._displayLatex = alt.display;
        this.deps.onSelectAlternative(alt, i);
        this.render();
      });
      this._altsEl.appendChild(btn);
    }
    if (this._altsEl.childElementCount <= 1) {
      this._altsEl.classList.add('hidden');
    }
  }

  _escape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
