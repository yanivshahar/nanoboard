import { renderLatexContent } from '../model/latex.js';
import { resolveColor } from '../model/palette.js';

const BAR_ICONS = {
  undo: `<svg viewBox="0 0 24 24"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`,
  clear: `<svg viewBox="0 0 24 24"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
  edit: `<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  check: `<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>`,
};

/** Quick 1-tap math patch symbols shown in Token Inspect mode. */
const QUICK_TOKEN_SYMBOLS = [
  { label: '(', title: 'Insert ( before token', kind: 'insert-before', snippet: '(' },
  { label: ')', title: 'Insert ) after token', kind: 'insert-after', snippet: ')' },
  { label: 'ẋ', title: 'Add dot accent (\\dot{})', kind: 'wrap-dot', snippet: '' },
  { label: '·', title: 'Insert \\cdot after token', kind: 'insert-after', snippet: '\\cdot' },
  { label: '−', title: 'Insert - after token', kind: 'insert-after', snippet: '-' },
  { label: '+', title: 'Insert + after token', kind: 'insert-after', snippet: '+' },
];

/**
 * Slim docked top bar (44px) for Math Ink:
 * - **Live / Splicing:** Streams KaTeX preview (with muted old context when appending/splicing)
 *   + compact chunk-only fix chips beneath the bar.
 * - **Token Inspect:** Tap any committed equation to inspect modular KaTeX token pills and
 *   rewrite, insert before/after, delete, or 1-tap patch a single piece without exploding the whole line.
 * - **Responsive `Auto` pill:** Inline on desktop, bottom-right thumb zone on mobile.
 */
export class MathInkStripUI {
  /**
   * @param {HTMLElement} rootEl
   * @param {{
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getColor: () => import('../model/types.js').PaletteKey,
   *   getKatex: () => any,
   *   autoCommit?: boolean,
   *   onSelectAlternative: (alt: { raw: string, chipDisplay?: string, display: string, commit: string }, idx: number) => void,
   *   onToggleAutoCommit: (next: boolean) => void,
   *   onUndoStroke: () => void,
   *   onClear: () => void,
   *   onEditRaw: () => void,
   *   onCommit: () => void,
   *   onInspectSelectToken: (idx: number) => void,
   *   onInspectStartSplice: (mode: 'replace' | 'insert-before' | 'insert-after') => void,
   *   onInspectQuickAction: (action: { kind: 'delete' | 'insert-before' | 'insert-after' | 'wrap-dot', snippet?: string }) => void,
   * }} deps
   */
  constructor(rootEl, deps) {
    this.rootEl = rootEl;
    this.deps = deps;

    this._visible = false;
    this._status = { state: 'idle', progress: 0, error: '' };
    this._displayLatex = '';
    this._alternatives = [];
    this._selectedIdx = 0;
    this._strokeCount = 0;
    this._canUndoClear = false;
    this._canReopenLast = false;
    this._quickFixMode = false;
    this._autoCommit = deps.autoCommit !== false;
    this._recognizing = false;
    this._nearCap = false;

    /** @type {{ prefix: string, suffix: string, chunkDisplay: string, hint?: string } | null} */
    this._spliceContext = null;
    /** @type {{ tokens: Array<{ text: string }>, selectedIdx: number } | null} */
    this._inspectState = null;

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
          <button type="button" class="ink-icon-btn" id="ink-undo" title="Undo stroke (Ctrl+Z)" aria-label="Undo last stroke">${BAR_ICONS.undo}</button>
          <button type="button" class="ink-icon-btn ink-icon-danger" id="ink-clear" title="Clear ink (Esc — tap Undo to restore)" aria-label="Clear ink">${BAR_ICONS.clear}</button>
          <button type="button" class="ink-icon-btn" id="ink-edit" title="Edit raw LaTeX" aria-label="Edit raw LaTeX">${BAR_ICONS.edit}</button>
          <button type="button" class="ink-auto-pill" id="ink-auto" aria-pressed="${this._autoCommit ? 'true' : 'false'}" title="Auto-place on new line (toggle)">
            <span class="ink-auto-dot" aria-hidden="true"></span>
            <span>Auto</span>
          </button>
          <button type="button" class="ink-icon-btn ink-icon-primary" id="ink-place" title="Place equation (Enter)" aria-label="Place equation">${BAR_ICONS.check}</button>
        </div>
      </div>
      <div class="ink-alts-strip hidden" id="ink-alts" role="listbox" aria-label="Math ink suggestions and patch actions"></div>
    `;

    // Compact bottom-left zoom capsule (mobile only via CSS)
    this._zoomPill = document.createElement('div');
    this._zoomPill.className = 'ui-floating ink-zoom-pill hidden';
    this._zoomPill.setAttribute('role', 'group');
    this._zoomPill.setAttribute('aria-label', 'Canvas zoom controls');
    this._zoomPill.innerHTML = `
      <button type="button" class="ink-zoom-step" id="ink-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
      <button type="button" class="ink-zoom-pct" id="ink-zoom-reset" title="Reset zoom to 100%">100%</button>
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
      const cx = window.innerWidth * 0.5;
      const cy = window.innerHeight * 0.5;
      this.deps.viewport.zoomAt(factor, cx, cy);
    };
    this._zoomPill.querySelector('#ink-zoom-out').addEventListener('click', () => zoomCenter(0.8));
    this._zoomPill.querySelector('#ink-zoom-in').addEventListener('click', () => zoomCenter(1.25));
    this._zoomPctBtn.addEventListener('click', () => this.deps.viewport.reset());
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

  /** @param {{ state: string, progress?: number, error?: string }} info */
  setModelStatus(info) {
    this._status = {
      state: info.state || 'idle',
      progress: info.progress ?? 0,
      error: info.error || '',
    };
    if (this._visible) this.render();
  }

  /**
   * @param {{
   *   strokeCount?: number,
   *   canUndoClear?: boolean,
   *   canReopenLast?: boolean,
   *   quickFixMode?: boolean,
   *   spliceContext?: { prefix: string, suffix: string, chunkDisplay: string, hint?: string } | null,
   *   inspectState?: { tokens: Array<{ text: string }>, selectedIdx: number } | null,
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
    if (typeof patch.canReopenLast === 'boolean') this._canReopenLast = patch.canReopenLast;
    if (typeof patch.quickFixMode === 'boolean') this._quickFixMode = patch.quickFixMode;
    if ('spliceContext' in patch) this._spliceContext = patch.spliceContext || null;
    if ('inspectState' in patch) this._inspectState = patch.inspectState || null;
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
    this._previewEl.style.color = resolveColor(this.deps.getColor(), theme);

    const isInspecting = Boolean(this._inspectState && this._inspectState.tokens.length > 0);
    const isSplicing = Boolean(this._spliceContext);

    // 1. Preview region (Token Inspect pills vs Splicing context vs Live/Quick-fix preview)
    if (isInspecting) {
      this._renderInspectTokens(katex);
    } else if (isSplicing) {
      this._renderSplicePreview(katex);
    } else {
      this._renderLivePreview(katex);
    }

    this._previewEl.classList.toggle(
      'is-recognizing',
      !isInspecting && this._recognizing && this._status.state === 'ready'
    );
    this._barRowEl.classList.toggle('is-continuing', isSplicing || isInspecting);
    this._barRowEl.classList.toggle('is-quick-fix', !isInspecting && !isSplicing && this._quickFixMode && this._strokeCount === 0);

    // 2. Slim bottom strip (Token Inspect actions vs Chunk-scoped fix chips)
    if (isInspecting) {
      this._renderInspectActions();
    } else {
      this._syncAltsStrip(katex);
    }

    // 3. Auto-commit toggle pill
    this._autoBtn.classList.toggle('is-on', this._autoCommit);
    this._autoBtn.setAttribute('aria-pressed', this._autoCommit ? 'true' : 'false');
    this._autoBtn.title = this._autoCommit
      ? 'Auto-place on new line: ON (tap to switch to manual ✓)'
      : 'Auto-place on new line: OFF (manual ✓ only)';

    // 4. Action button states
    const hasStrokes = this._strokeCount > 0;
    const hasLatex = Boolean(this._displayLatex.trim()) || isInspecting;
    const canUndo = hasStrokes || this._canUndoClear || this._canReopenLast;
    this._undoBtn.disabled = isInspecting || !canUndo;
    if (!hasStrokes && !this._canUndoClear && this._canReopenLast) {
      this._undoBtn.title = 'Re-open last chunk as ink (Ctrl+Z)';
      this._undoBtn.setAttribute('aria-label', 'Re-open last chunk as ink');
    } else {
      this._undoBtn.title = 'Undo stroke (Ctrl+Z)';
      this._undoBtn.setAttribute('aria-label', 'Undo last stroke');
    }

    this._clearBtn.disabled = !hasStrokes && !isInspecting && !isSplicing;
    this._clearBtn.title = isInspecting
      ? 'Close token editor (Esc)'
      : isSplicing
        ? 'Cancel patch (Esc)'
        : 'Clear ink (Esc — tap Undo to restore)';
    this._editBtn.disabled = !hasLatex;
    this._editBtn.title = isInspecting || (this._quickFixMode && !hasStrokes)
      ? 'Edit raw LaTeX'
      : 'Edit raw LaTeX';
    this._placeBtn.disabled = !hasStrokes;
    this._placeBtn.classList.toggle('is-near-cap', this._nearCap && hasStrokes);
  }

  _renderLivePreview(katex) {
    const pct = Math.round((this._status.progress || 0) * 100);
    const key = `live|${Boolean(katex)}|${this._status.state}|${this._status.state === 'loading' ? pct : ''}|${this._status.error}|${this._strokeCount > 0 ? 1 : 0}|${this._quickFixMode ? 1 : 0}|${this._displayLatex}`;
    if (key === this._lastPreviewKey) return;
    this._lastPreviewKey = key;

    if (this._status.state === 'error') {
      this._previewEl.innerHTML = `<span class="ink-strip-error">Model error: ${this._escape(this._status.error)}</span>`;
    } else if (this._status.state === 'loading') {
      this._previewEl.innerHTML = `<span class="ink-strip-hint">Loading math model… ${pct}%</span>`;
    } else if (!this._displayLatex) {
      this._previewEl.innerHTML =
        this._strokeCount > 0
          ? `<span class="ink-strip-hint">Recognizing…</span>`
          : `<span class="ink-strip-hint">Draw math · Tap equation to patch</span>`;
    } else {
      const { html } = renderLatexContent(katex, this._displayLatex, 'math');
      this._previewEl.innerHTML = html;
      this._previewEl.scrollLeft = this._previewEl.scrollWidth;
    }
  }

  _renderSplicePreview(katex) {
    const sc = this._spliceContext;
    if (!sc) return;
    const key = `splice|${Boolean(katex)}|${sc.prefix}|${sc.chunkDisplay}|${sc.suffix}|${sc.hint || ''}|${this._strokeCount > 0 ? 1 : 0}`;
    if (key === this._lastPreviewKey) return;
    this._lastPreviewKey = key;

    const parts = [];
    if (sc.prefix) {
      const { html } = renderLatexContent(katex, sc.prefix, 'math');
      parts.push(`<span class="ink-splice-muted">${html}</span>`);
    }
    if (sc.chunkDisplay) {
      const { html } = renderLatexContent(katex, sc.chunkDisplay, 'math');
      parts.push(`<span class="ink-splice-slot">${html}</span>`);
    } else {
      const placeholder = this._strokeCount > 0 ? '…' : sc.hint || 'Draw here';
      parts.push(`<span class="ink-splice-slot"><span class="ink-strip-hint">${this._escape(placeholder)}</span></span>`);
    }
    if (sc.suffix) {
      const { html } = renderLatexContent(katex, sc.suffix, 'math');
      parts.push(`<span class="ink-splice-muted">${html}</span>`);
    }

    this._previewEl.innerHTML = `<span class="ink-splice-wrap">${parts.join('')}</span>`;
    const slotEl = this._previewEl.querySelector('.ink-splice-slot');
    if (slotEl) {
      slotEl.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }

  _renderInspectTokens(katex) {
    const st = this._inspectState;
    if (!st) return;
    const key = `inspect|${Boolean(katex)}|${st.selectedIdx}|${st.tokens.map((t) => t.text).join('||')}`;
    if (key === this._lastPreviewKey) return;
    this._lastPreviewKey = key;

    const stripEl = document.createElement('div');
    stripEl.className = 'ink-token-strip';

    let selectedBtn = null;
    for (let i = 0; i < st.tokens.length; i++) {
      const tok = st.tokens[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ink-token-pill${i === st.selectedIdx ? ' is-selected' : ''}`;
      btn.title = `Select ${tok.text}`;
      const { html } = renderLatexContent(katex, tok.text, 'math');
      btn.innerHTML = html;
      btn.addEventListener('click', () => this.deps.onInspectSelectToken(i));
      stripEl.appendChild(btn);
      if (i === st.selectedIdx) selectedBtn = btn;
    }

    this._previewEl.innerHTML = '';
    this._previewEl.appendChild(stripEl);
    if (selectedBtn) {
      selectedBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }

  _renderInspectActions() {
    const key = `inspect-actions|${this._inspectState?.selectedIdx ?? 0}`;
    this._altsEl.classList.remove('hidden');
    if (key === this._lastAltsKey) return;
    this._lastAltsKey = key;

    this._altsEl.innerHTML = '';

    const addBtn = (label, title, cls, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ink-patch-btn${cls ? ` ${cls}` : ''}`;
      btn.textContent = label;
      btn.title = title;
      btn.addEventListener('click', onClick);
      this._altsEl.appendChild(btn);
    };

    addBtn('+← Ink', 'Handwrite to insert before selected token', '', () =>
      this.deps.onInspectStartSplice('insert-before')
    );
    addBtn('Rewrite', 'Handwrite to replace selected token', 'is-primary', () =>
      this.deps.onInspectStartSplice('replace')
    );
    addBtn('Ink →+', 'Handwrite to insert after selected token', '', () =>
      this.deps.onInspectStartSplice('insert-after')
    );
    addBtn('⌫', 'Delete selected token', 'is-danger', () =>
      this.deps.onInspectQuickAction({ kind: 'delete' })
    );

    const sep = document.createElement('span');
    sep.className = 'ink-patch-sep';
    this._altsEl.appendChild(sep);

    for (const sym of QUICK_TOKEN_SYMBOLS) {
      addBtn(sym.label, sym.title, 'ink-patch-sym', () =>
        this.deps.onInspectQuickAction({ kind: /** @type {any} */ (sym.kind), snippet: sym.snippet })
      );
    }
  }

  _syncAltsStrip(katex) {
    const show = this._alternatives.length > 1 && (this._strokeCount > 0 || this._quickFixMode);
    this._altsEl.classList.toggle('hidden', !show);
    if (!show) {
      if (this._lastAltsKey !== '') {
        this._lastAltsKey = '';
        this._altsEl.innerHTML = '';
      }
      return;
    }

    const topAlts = this._alternatives.slice(0, 3);
    const altsKey = `alts|${Boolean(katex)}|${this._selectedIdx}|${topAlts.map((a) => a.chipDisplay || a.display).join('||')}`;
    if (altsKey === this._lastAltsKey) return;
    this._lastAltsKey = altsKey;

    this._altsEl.innerHTML = '';
    for (let i = 0; i < topAlts.length; i++) {
      const alt = topAlts[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ink-alt-pill${i === this._selectedIdx ? ' is-active' : ''}`;
      // Render ONLY the chunk-scoped candidate in the fix chip so long lines stay compact!
      const { html } = renderLatexContent(katex, alt.chipDisplay || alt.display, 'math');
      btn.innerHTML = html;
      btn.addEventListener('click', () => {
        this._selectedIdx = i;
        this._displayLatex = alt.display;
        this.deps.onSelectAlternative(alt, i);
        this.render();
      });
      this._altsEl.appendChild(btn);
    }
  }

  _escape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
