import { PALETTE_KEYS, PALETTE_LABELS, resolveColor } from '../model/palette.js?v=14';
import { renderLatexContent } from '../model/latex.js?v=19';

/** Quick-insert math snippets for fast typing on mobile & PC. */
const QUICK_SNIPPETS = [
  { label: 'a/b', insert: '\\frac{}{}', caretOffset: 6 },
  { label: 'xⁿ', insert: '^{}', caretOffset: 2 },
  { label: 'xₙ', insert: '_{}', caretOffset: 2 },
  { label: '√', insert: '\\sqrt{}', caretOffset: 6 },
  { label: '∑', insert: '\\sum_{i=1}^{n} ', caretOffset: 15 },
  { label: '∫', insert: '\\int_{a}^{b} ', caretOffset: 13 },
  { label: 'lim', insert: '\\lim_{x \\to 0} ', caretOffset: 15 },
  { label: '→', insert: '\\to ', caretOffset: 4 },
  { label: 'α', insert: '\\alpha ', caretOffset: 7 },
  { label: 'β', insert: '\\beta ', caretOffset: 6 },
  { label: 'θ', insert: '\\theta ', caretOffset: 7 },
  { label: 'π', insert: '\\pi ', caretOffset: 4 },
  { label: '∞', insert: '\\infty ', caretOffset: 7 },
  { label: '±', insert: '\\pm ', caretOffset: 4 },
  { label: '≤', insert: '\\le ', caretOffset: 4 },
  { label: '≥', insert: '\\ge ', caretOffset: 4 },
  { label: '≠', insert: '\\neq ', caretOffset: 5 },
  { label: '·', insert: '\\cdot ', caretOffset: 6 },
  { label: 'text', insert: '\\text{}', caretOffset: 6 },
];

/**
 * Floating live KaTeX editor anchored to world coordinates and clamped inside visualViewport
 * so mobile soft keyboards never hide the preview or input.
 */
export class LatexEditorUI {
  /**
   * @param {HTMLElement} rootEl
   * @param {{
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getKatex: () => any,
   *   onCommit: (payload: {
   *     id: string | null,
   *     wx?: number,
   *     wy?: number,
   *     content: string,
   *     mode: import('../model/types.js').LatexMode,
   *     color: import('../model/types.js').PaletteKey,
   *     scale?: number,
   *   }) => void,
   *   onDelete: (id: string) => void,
   * }} deps
   */
  constructor(rootEl, deps) {
    this.rootEl = rootEl;
    this.deps = deps;

    this._open = false;
    this._session = null;
    this._previewRaf = 0;

    this._onOutsidePointerDown = (e) => {
      if (!this._open) return;
      if (!this.rootEl.contains(/** @type {Node} */ (e.target))) {
        this.commit();
      }
    };

    this._onViewportResize = () => {
      if (this._open) this._positionCard();
    };

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', this._onViewportResize);
      window.visualViewport.addEventListener('scroll', this._onViewportResize);
    }
    window.addEventListener('resize', this._onViewportResize);
  }

  isOpen() {
    return this._open;
  }

  /**
   * Open the floating LaTeX editor for a new or existing LaTeX item.
   * @param {{
   *   id: string | null,
   *   wx: number,
   *   wy: number,
   *   content: string,
   *   mode: import('../model/types.js').LatexMode,
   *   color: import('../model/types.js').PaletteKey,
   *   scale?: number,
   * }} opts
   * @param {typeof this.deps.onCommit} [onSave] Optional handler for an uncommitted ink draft.
   */
  open(opts, onSave = this.deps.onCommit) {
    this._onSave = onSave;
    this._open = true;
    this._session = {
      id: opts.id || null,
      wx: opts.wx,
      wy: opts.wy,
      content: opts.content || '',
      mode: opts.mode === 'mixed' ? 'mixed' : 'math',
      color: opts.color || 'ink',
      ...(Number.isFinite(opts.scale) && opts.scale > 0 ? { scale: opts.scale } : {}),
    };

    this._render();
    this.rootEl.classList.remove('hidden');
    this._positionCard();

    // Delay outside-click listener by one tick so the opening click doesn't immediately commit
    setTimeout(() => {
      if (this._open) {
        document.addEventListener('pointerdown', this._onOutsidePointerDown, true);
      }
    }, 0);

    requestAnimationFrame(() => {
      this._textarea?.focus();
      if (this._textarea && this._session.content) {
        const len = this._textarea.value.length;
        this._textarea.setSelectionRange(len, len);
      }
    });
  }

  close() {
    if (!this._open) return;
    this._open = false;
    this._session = null;
    this._onSave = null;
    this._previewRaf = 0;
    document.removeEventListener('pointerdown', this._onOutsidePointerDown, true);
    this.rootEl.classList.add('hidden');
    this.rootEl.innerHTML = '';
  }

  commit() {
    if (!this._open || !this._session) return;
    const content = (this._textarea?.value ?? this._session.content).trim();
    // For existing equations the opening coordinates only position the editor.
    const { id, mode, color } = this._session;
    const payload = id ? { id, mode, color, content } : { ...this._session, content };
    const save = this._onSave;
    this.close();

    if (content) {
      save(payload);
    } else if (payload.id) {
      this.deps.onDelete(payload.id);
    }
  }

  _render() {
    const s = this._session;
    const theme = this.deps.getTheme();

    this.rootEl.innerHTML = `
      <div class="latex-editor-card">
        <div class="latex-editor-header">
          <div class="mode-toggle" role="group" aria-label="LaTeX mode">
            <button type="button" data-mode="math" class="${s.mode === 'math' ? 'is-active' : ''}">Math</button>
            <button type="button" data-mode="mixed" class="${s.mode === 'mixed' ? 'is-active' : ''}">Text + $</button>
          </div>
          <div class="toolbar-group" id="editor-colors" style="gap:5px"></div>
        </div>

        <div class="latex-preview-box" id="editor-preview"></div>
        <div class="latex-error-hint hidden" id="editor-error"></div>

        <textarea
          class="latex-textarea"
          id="editor-textarea"
          rows="2"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          placeholder="${s.mode === 'math' ? 'Type LaTeX, e.g. \\int_0^\\infty e^{-x^2}\\,dx' : 'Type text with $inline$ or $$display$$ math'}"
        ></textarea>

        <div class="math-quick-bar" id="editor-quick-bar" aria-label="Quick math symbols"></div>

        <div class="latex-editor-footer">
          <div>
            ${s.id ? '<button type="button" class="btn-secondary" id="editor-delete" style="color:var(--danger)">Delete</button>' : '<span class="kbd-hint">Ctrl+Enter to place</span>'}
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn-secondary" id="editor-cancel">Cancel</button>
            <button type="button" class="btn-primary" id="editor-done">Done</button>
          </div>
        </div>
      </div>
    `;

    this._previewEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#editor-preview'));
    this._errorEl = /** @type {HTMLElement} */ (this.rootEl.querySelector('#editor-error'));
    this._textarea = /** @type {HTMLTextAreaElement} */ (this.rootEl.querySelector('#editor-textarea'));
    this._textarea.value = s.content;

    // Mode buttons
    for (const btn of this.rootEl.querySelectorAll('.mode-toggle button')) {
      btn.addEventListener('click', () => {
        const nextMode = /** @type {'math' | 'mixed'} */ (btn.getAttribute('data-mode'));
        if (!this._session || this._session.mode === nextMode) return;
        this._session.mode = nextMode;
        for (const b of this.rootEl.querySelectorAll('.mode-toggle button')) {
          b.classList.toggle('is-active', b.getAttribute('data-mode') === nextMode);
        }
        this._textarea.placeholder =
          nextMode === 'math'
            ? 'Type LaTeX, e.g. \\int_0^\\infty e^{-x^2}\\,dx'
            : 'Type text with $inline$ or $$display$$ math';
        this._updatePreview();
        this._textarea.focus();
      });
    }

    // Color swatches
    const colorWrap = this.rootEl.querySelector('#editor-colors');
    for (const key of PALETTE_KEYS) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = `color-swatch${key === s.color ? ' is-active' : ''}`;
      sw.style.width = '18px';
      sw.style.height = '18px';
      sw.style.setProperty('--swatch-color', resolveColor(key, theme));
      sw.title = PALETTE_LABELS[key];
      sw.addEventListener('click', () => {
        if (!this._session) return;
        this._session.color = key;
        for (const el of colorWrap.querySelectorAll('.color-swatch')) {
          el.classList.toggle('is-active', el === sw);
        }
        this._updatePreview();
      });
      colorWrap.appendChild(sw);
    }

    // Quick-math chips
    const quickBar = this.rootEl.querySelector('#editor-quick-bar');
    for (const chip of QUICK_SNIPPETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'math-chip';
      btn.textContent = chip.label;
      btn.title = chip.insert;
      btn.addEventListener('pointerdown', (e) => e.preventDefault()); // keep textarea focus on mobile
      btn.addEventListener('click', () => this._insertSnippet(chip.insert, chip.caretOffset));
      quickBar.appendChild(btn);
    }

    // Textarea events
    this._textarea.addEventListener('input', () => {
      if (this._session) {
        this._session.content = this._textarea.value;
      }
      this._schedulePreview();
    });

    this._textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.commit();
      }
    });

    // Footer buttons
    this.rootEl.querySelector('#editor-cancel').addEventListener('click', () => this.close());
    this.rootEl.querySelector('#editor-done').addEventListener('click', () => this.commit());

    const delBtn = this.rootEl.querySelector('#editor-delete');
    if (delBtn && s.id) {
      delBtn.addEventListener('click', () => {
        const id = s.id;
        this.close();
        this.deps.onDelete(id);
      });
    }

    this._updatePreview();
  }

  _insertSnippet(text, caretOffset) {
    const ta = this._textarea;
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    const pos = start + caretOffset;
    ta.focus();
    ta.setSelectionRange(pos, pos);
    if (this._session) {
      this._session.content = ta.value;
    }
    this._updatePreview();
  }

  _schedulePreview() {
    if (this._previewRaf) return;
    this._previewRaf = requestAnimationFrame(() => {
      this._previewRaf = 0;
      this._updatePreview();
    });
  }

  _updatePreview() {
    if (!this._session || !this._previewEl || !this._errorEl) return;
    const theme = this.deps.getTheme();
    this._previewEl.style.color = resolveColor(this._session.color, theme);

    const src = this._session.content;
    if (!src.trim()) {
      this._previewEl.innerHTML = '<span class="latex-preview-placeholder">Live KaTeX preview…</span>';
      this._errorEl.classList.add('hidden');
      this._errorEl.textContent = '';
      return;
    }

    const { html, error } = renderLatexContent(this.deps.getKatex(), src, this._session.mode);
    this._previewEl.innerHTML = html;
    if (error) {
      this._errorEl.textContent = error.replace(/^KaTeX parse error:\s*/i, '');
      this._errorEl.classList.remove('hidden');
    } else {
      this._errorEl.classList.add('hidden');
      this._errorEl.textContent = '';
    }
  }

  _positionCard() {
    if (!this._session) return;
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const offsetLeft = vv ? vv.offsetLeft : 0;
    const offsetTop = vv ? vv.offsetTop : 0;

    const screen = this.deps.viewport.worldToScreen(this._session.wx, this._session.wy);
    const cardRect = this.rootEl.getBoundingClientRect();
    const cardW = cardRect.width || Math.min(440, vw - 20);
    const cardH = cardRect.height || 260;

    const margin = 10;
    let left = screen.x - cardW * 0.25;
    let top = screen.y + 20;

    // If it overflows bottom (or mobile soft keyboard), flip above the point
    if (top + cardH > offsetTop + vh - margin) {
      top = screen.y - cardH - 16;
    }

    left = Math.max(offsetLeft + margin, Math.min(offsetLeft + vw - cardW - margin, left));
    top = Math.max(offsetTop + margin, Math.min(offsetTop + vh - cardH - margin, top));

    this.rootEl.style.left = `${Math.round(left)}px`;
    this.rootEl.style.top = `${Math.round(top)}px`;
  }
}
