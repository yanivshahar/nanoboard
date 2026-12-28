import { renderLatexContent } from '../model/latex.js';
import { resolveColor } from '../model/palette.js';

/**
 * Floating Live KaTeX Strip anchored above/below the user's ghost-ink lane.
 * Displays real-time recognized LaTeX, 1-tap top-K beam disambiguation pills,
 * model download progress on first activation, and Undo / Clear / Edit / Place actions.
 */
export class MathInkStripUI {
  /**
   * @param {HTMLElement} rootEl
   * @param {{
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getColor: () => import('../model/types.js').PaletteKey,
   *   getKatex: () => any,
   *   onSelectAlternative: (alt: { raw: string, display: string, commit: string }) => void,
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
    this._anchor = /** @type {{ minX: number, minY: number, maxX: number, maxY: number } | null} */ (null);
    this._status = { state: 'idle', progress: 0, error: '' };
    this._displayLatex = '';
    this._alternatives = [];
    this._selectedIdx = 0;
    this._strokeCount = 0;
    this._latencyMs = 0;
    this._recognizing = false;

    this._buildDom();
    this._onResize = () => {
      if (this._visible) this.reposition();
    };
    window.addEventListener('resize', this._onResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', this._onResize);
      window.visualViewport.addEventListener('scroll', this._onResize);
    }
  }

  _buildDom() {
    this.rootEl.className = 'ui-floating ink-strip hidden';
    this.rootEl.setAttribute('role', 'region');
    this.rootEl.setAttribute('aria-label', 'Live handwritten math preview');

    this.rootEl.innerHTML = `
      <div class="ink-strip-top">
        <div class="ink-strip-preview" id="ink-preview">
          <span class="ink-strip-hint">Scribble math anywhere…</span>
        </div>
        <div class="ink-strip-meta" id="ink-meta"></div>
      </div>
      <div class="ink-strip-alts hidden" id="ink-alts" aria-label="Alternative interpretations"></div>
      <div class="ink-strip-actions">
        <div class="ink-strip-btn-group">
          <button type="button" class="ink-btn" id="ink-undo" title="Undo last stroke (Ctrl+Z)">Undo</button>
          <button type="button" class="ink-btn" id="ink-clear" title="Clear ink (Esc)">Clear</button>
          <button type="button" class="ink-btn" id="ink-edit" title="Edit raw LaTeX">Edit</button>
        </div>
        <button type="button" class="ink-btn ink-btn-primary" id="ink-place" title="Place equation (Enter)">Place ✓</button>
      </div>
    `;

    // Prevent taps on the strip from triggering canvas pointerdown
    this.rootEl.addEventListener('pointerdown', (e) => e.stopPropagation());

    this._previewEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-preview'));
    this._metaEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-meta'));
    this._altsEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#ink-alts'));
    this._undoBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-undo'));
    this._clearBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-clear'));
    this._editBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-edit'));
    this._placeBtn = /** @type {HTMLButtonElement} */ (this.rootEl.querySelector('#ink-place'));

    this._undoBtn.addEventListener('click', () => this.deps.onUndoStroke());
    this._clearBtn.addEventListener('click', () => this.deps.onClear());
    this._editBtn.addEventListener('click', () => this.deps.onEditRaw());
    this._placeBtn.addEventListener('click', () => this.deps.onCommit());
  }

  show() {
    this._visible = true;
    this.rootEl.classList.remove('hidden');
    this.render();
  }

  hide() {
    this._visible = false;
    this.rootEl.classList.add('hidden');
  }

  isVisible() {
    return this._visible;
  }

  /**
   * @param {{ state: string, progress?: number, error?: string }} info
   */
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
   *   anchor?: { minX: number, minY: number, maxX: number, maxY: number } | null,
   *   strokeCount?: number,
   *   recognizing?: boolean,
   *   displayLatex?: string,
   *   alternatives?: Array<{ raw: string, display: string, commit: string, logProb?: number }>,
   *   selectedIdx?: number,
   *   latencyMs?: number,
   * }} patch
   */
  update(patch) {
    if ('anchor' in patch) this._anchor = patch.anchor ?? null;
    if (typeof patch.strokeCount === 'number') this._strokeCount = patch.strokeCount;
    if (typeof patch.recognizing === 'boolean') this._recognizing = patch.recognizing;
    if (typeof patch.displayLatex === 'string') this._displayLatex = patch.displayLatex;
    if (Array.isArray(patch.alternatives)) this._alternatives = patch.alternatives;
    if (typeof patch.selectedIdx === 'number') this._selectedIdx = patch.selectedIdx;
    if (typeof patch.latencyMs === 'number') this._latencyMs = patch.latencyMs;
    if (this._visible) this.render();
  }

  render() {
    const katex = this.deps.getKatex();
    const theme = this.deps.getTheme();
    this._previewEl.style.color = resolveColor(this.deps.getColor(), theme);

    // 1. Preview content
    if (this._status.state === 'error') {
      this._previewEl.innerHTML = `<span class="ink-strip-error">Model error: ${this._escape(this._status.error)}</span>`;
    } else if (this._status.state === 'loading') {
      const pct = Math.round((this._status.progress || 0) * 100);
      this._previewEl.innerHTML = `<span class="ink-strip-hint">Loading local math model (~2.6 MB)… ${pct}%</span>`;
    } else if (!this._displayLatex) {
      this._previewEl.innerHTML =
        this._strokeCount > 0
          ? `<span class="ink-strip-hint">Recognizing…</span>`
          : `<span class="ink-strip-hint">Scribble math — scribble over mistakes to erase</span>`;
    } else {
      const { html } = renderLatexContent(katex, this._displayLatex, 'math');
      this._previewEl.innerHTML = html;
    }

    // 2. Meta badge
    if (this._recognizing && this._status.state === 'ready') {
      this._metaEl.textContent = '…';
    } else if (this._latencyMs > 0 && this._strokeCount > 0) {
      this._metaEl.textContent = `${this._latencyMs}ms`;
    } else {
      this._metaEl.textContent = '';
    }

    // 3. Top-K 1-tap disambiguation pills (show when >1 distinct beam exists)
    if (this._alternatives.length > 1 && this._strokeCount > 0) {
      this._altsEl.classList.remove('hidden');
      this._altsEl.innerHTML = '';
      for (let i = 0; i < Math.min(3, this._alternatives.length); i++) {
        const alt = this._alternatives[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `ink-alt-pill${i === this._selectedIdx ? ' is-active' : ''}`;
        const { html } = renderLatexContent(katex, alt.display, 'math');
        btn.innerHTML = html;
        btn.addEventListener('click', () => {
          this._selectedIdx = i;
          this._displayLatex = alt.display;
          this.deps.onSelectAlternative(alt);
          this.render();
        });
        this._altsEl.appendChild(btn);
      }
    } else {
      this._altsEl.classList.add('hidden');
      this._altsEl.innerHTML = '';
    }

    // 4. Button enable states
    const hasStrokes = this._strokeCount > 0;
    const hasLatex = Boolean(this._displayLatex.trim());
    this._undoBtn.disabled = !hasStrokes;
    this._clearBtn.disabled = !hasStrokes;
    this._editBtn.disabled = !hasLatex;
    this._placeBtn.disabled = !hasLatex;

    this.reposition();
  }

  reposition() {
    if (!this._visible) return;
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const offsetLeft = vv ? vv.offsetLeft : 0;
    const offsetTop = vv ? vv.offsetTop : 0;

    const rect = this.rootEl.getBoundingClientRect();
    const cardW = rect.width || Math.min(360, vw - 20);
    const cardH = rect.height || 92;
    const margin = 12;
    const topSafe = offsetTop + 62; // stay below room bar
    const bottomSafe = offsetTop + vh - 76; // stay above bottom toolbar

    let left = offsetLeft + (vw - cardW) * 0.5;
    let top = topSafe;

    if (this._anchor) {
      const topLeft = this.deps.viewport.worldToScreen(this._anchor.minX, this._anchor.minY);
      const botRight = this.deps.viewport.worldToScreen(this._anchor.maxX, this._anchor.maxY);
      const centerX = (topLeft.x + botRight.x) * 0.5;
      left = centerX - cardW * 0.5;
      // Prefer placing right above the ghost-ink lane; flip below if too close to top bar
      top = topLeft.y - cardH - 18;
      if (top < topSafe) {
        top = botRight.y + 18;
      }
    }

    left = Math.max(offsetLeft + margin, Math.min(offsetLeft + vw - cardW - margin, left));
    top = Math.max(topSafe, Math.min(bottomSafe - cardH, top));

    this.rootEl.style.left = `${Math.round(left)}px`;
    this.rootEl.style.top = `${Math.round(top)}px`;
  }

  _escape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
