import { resolveColor } from '../model/palette.js?v=14';
import { renderLatexContent } from '../model/latex.js?v=19';

/**
 * Synchronized DOM overlay for crisp, zoom-independent KaTeX math & text+math nodes.
 * Locked 1:1 to Viewport CSS transform; only re-renders KaTeX when a node's source or mode changes.
 */
export class LatexOverlay {
  /**
   * @param {HTMLElement} container
   * @param {{
   *   state: import('../core/state.js').BoardState,
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getSelectedId: () => string | null,
   *   getKatex: () => any,
   * }} deps
   */
  constructor(container, deps) {
    this.container = container;
    this.deps = deps;
    /** @type {Map<string, { el: HTMLElement, contentEl: HTMLElement, renderKey: string }>} */
    this.nodes = new Map();
    /** @type {Map<string, { el: HTMLElement, renderKey: string }>} */
    this.remoteDrafts = new Map();
    /** @type {string | null} */
    this._continuingId = null;
    /** @type {string | null} */
    this._draggingId = null;
    /** @type {HTMLElement | null} */
    this._measureEl = null;
    /** @type {HTMLElement | null} */
    this._measureContentEl = null;
    this.syncViewport();
  }

  syncViewport() {
    this.container.style.transform = this.deps.viewport.getCssTransform();
    const selectedId = this.deps.getSelectedId();
    if (selectedId) {
      this._updateHandleScale(selectedId);
    }
  }

  /**
   * Show or clear an ephemeral live Math Ink LaTeX preview from a remote peer.
   * @param {string} clientId
   * @param {{ wx: number, wy: number, latex: string, color: string } | null} draft
   */
  setRemoteDraft(clientId, draft) {
    const existing = this.remoteDrafts.get(clientId);
    if (!draft || !draft.latex) {
      if (existing) {
        existing.el.remove();
        this.remoteDrafts.delete(clientId);
      }
      return;
    }

    let entry = existing;
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'latex-node remote-latex-draft';
      this.container.appendChild(el);
      entry = { el, renderKey: '' };
      this.remoteDrafts.set(clientId, entry);
    }

    const theme = this.deps.getTheme();
    const katex = this.deps.getKatex();
    const scale = typeof draft.scale === 'number' && draft.scale > 0 ? draft.scale : 1;
    entry.el.style.left = `${draft.wx}px`;
    entry.el.style.top = `${draft.wy}px`;
    entry.el.style.transform = `scale(${scale})`;
    entry.el.style.color = resolveColor(draft.color || 'ink', theme);

    const key = `${Boolean(katex)}|${draft.latex}`;
    if (entry.renderKey !== key) {
      const { html } = renderLatexContent(katex, draft.latex, 'math');
      entry.el.innerHTML = html;
      entry.renderKey = key;
    }
  }

  clearRemoteDrafts() {
    for (const entry of this.remoteDrafts.values()) {
      entry.el.remove();
    }
    this.remoteDrafts.clear();
  }

  /**
   * Reconcile DOM nodes with current active `latex` items in BoardState.
   * @param {boolean} [forceRerender=false]
   */
  syncAll(forceRerender = false) {
    const theme = this.deps.getTheme();
    const selectedId = this.deps.getSelectedId();
    const katex = this.deps.getKatex();
    const activeIds = new Set();

    for (const item of this.deps.state.getAllActive()) {
      if (item.type !== 'latex') continue;
      activeIds.add(item.id);
      this._upsertNode(item, theme, selectedId, katex, forceRerender);
    }

    for (const [id, entry] of this.nodes.entries()) {
      if (!activeIds.has(id)) {
        entry.el.remove();
        this.nodes.delete(id);
        if (this._continuingId === id) this._continuingId = null;
        if (this._draggingId === id) this._draggingId = null;
      }
    }
  }

  /**
   * Update only colors & selection classes (fast path for theme toggle or selection change).
   */
  syncStyles() {
    const theme = this.deps.getTheme();
    const selectedId = this.deps.getSelectedId();
    for (const [id, entry] of this.nodes.entries()) {
      const item = this.deps.state.get(id);
      if (!item || item.deleted || item.type !== 'latex') continue;
      entry.el.style.color = resolveColor(item.color, theme);
      const isSelected = id === selectedId;
      entry.el.classList.toggle('is-selected', isSelected);
      if (isSelected) {
        this._updateHandleScale(id, item.scale || 1);
      }
    }
  }

  /**
   * Instant 60fps local DOM preview during drag/resize without rebuilding toolbar or flooding sync.
   * @param {string} id
   * @param {{ x?: number, y?: number, scale?: number, width?: number }} patch
   */
  applyPreview(id, patch) {
    const entry = this.nodes.get(id);
    if (!entry) return;
    if (typeof patch.x === 'number') entry.el.style.left = `${patch.x}px`;
    if (typeof patch.y === 'number') entry.el.style.top = `${patch.y}px`;
    if (typeof patch.scale === 'number') {
      entry.el.style.transform = `scale(${patch.scale})`;
      this._updateHandleScale(id, patch.scale);
    }
    if (typeof patch.width === 'number' && patch.width > 0) {
      entry.el.style.width = `${patch.width}px`;
      entry.el.style.maxWidth = 'none';
    }
  }

  /**
   * @param {string} id
   * @param {number} [nodeScale]
   */
  _updateHandleScale(id, nodeScale) {
    const entry = this.nodes.get(id);
    if (!entry) return;
    const scale = nodeScale ?? this.deps.state.get(id)?.scale ?? 1;
    const inv = Math.min(6, Math.max(0.2, 1 / (scale * this.deps.viewport.scale)));
    entry.el.style.setProperty('--inv-scale', String(Math.round(inv * 1000) / 1000));
  }

  /**
   * @param {import('../model/types.js').LatexItem} item
   * @param {import('../model/types.js').ThemeMode} theme
   * @param {string | null} selectedId
   * @param {any} katex
   * @param {boolean} forceRerender
   */
  _upsertNode(item, theme, selectedId, katex, forceRerender) {
    let entry = this.nodes.get(item.id);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'latex-node';
      el.dataset.id = item.id;

      const contentEl = document.createElement('div');
      contentEl.className = 'latex-node-content';

      const widthHandle = document.createElement('div');
      widthHandle.className = 'latex-width-handle';
      widthHandle.title = 'Drag to change width';

      const handle = document.createElement('div');
      handle.className = 'latex-resize-handle';
      handle.title = 'Drag to scale';

      el.appendChild(contentEl);
      el.appendChild(widthHandle);
      el.appendChild(handle);
      this.container.appendChild(el);

      entry = { el, contentEl, renderKey: '' };
      this.nodes.set(item.id, entry);
    }

    const mode = item.mode === 'mixed' ? 'mixed' : 'math';
    const scale = typeof item.scale === 'number' && item.scale > 0 ? item.scale : 1;

    entry.el.dataset.mode = mode;
    entry.el.style.left = `${item.x}px`;
    entry.el.style.top = `${item.y}px`;
    entry.el.style.transform = `scale(${scale})`;
    entry.el.style.color = resolveColor(item.color, theme);
    entry.el.classList.toggle('is-selected', item.id === selectedId);
    entry.el.classList.toggle('is-ink-continuing', item.id === this._continuingId);
    entry.el.classList.toggle('is-ink-dragging', item.id === this._draggingId);

    if (mode === 'mixed' && typeof item.width === 'number' && item.width > 0) {
      entry.el.style.width = `${item.width}px`;
      entry.el.style.maxWidth = 'none';
    } else {
      entry.el.style.width = '';
      entry.el.style.maxWidth = '';
    }

    this._updateHandleScale(item.id, scale);

    const nextKey = `${Boolean(katex)}|${mode}|${item.content}`;
    if (forceRerender || entry.renderKey !== nextKey) {
      const { html } = renderLatexContent(katex, item.content, mode);
      entry.contentEl.innerHTML = html || '<span class="latex-preview-placeholder">Empty</span>';
      entry.renderKey = nextKey;
    }
  }

  /**
   * Return the current unscaled CSS offsetWidth of a LaTeX node.
   * @param {string} id
   * @returns {number}
   */
  getNodeUnscaledWidth(id) {
    const entry = this.nodes.get(id);
    return entry ? entry.el.offsetWidth : 240;
  }

  /**
   * Check proximity (in screen pixels) to the selected LaTeX node's resize handles.
   * Guarantees mobile touches slightly outside the small handle dot still grab it reliably.
   * @param {string} id
   * @param {number} wx
   * @param {number} wy
   * @param {number} viewportScale
   * @returns {'scale' | 'width' | null}
   */
  getSelectedHandleHit(id, wx, wy, viewportScale) {
    const item = this.deps.state.get(id);
    if (!item || item.deleted || item.type !== 'latex') return null;
    const b = this.getLatexNodeWorldBounds(id);
    if (!b) return null;

    const hitRadiusWorld = 24 / Math.max(0.15, viewportScale);

    // Bottom-right scale corner handle
    if (Math.hypot(wx - b.maxX, wy - b.maxY) <= hitRadiusWorld) {
      return 'scale';
    }

    // Right-edge width handle (mixed mode only)
    if (item.mode === 'mixed') {
      const midY = (b.minY + b.maxY) * 0.5;
      if (Math.abs(wx - b.maxX) <= hitRadiusWorld && Math.abs(wy - midY) <= Math.max(hitRadiusWorld, (b.maxY - b.minY) * 0.35)) {
        return 'width';
      }
    }

    return null;
  }

  /**
   * Compute world-space bounding box for a rendered LaTeX node (for Eraser/Select hit-testing).
   * @param {string} id
   * @returns {{ minX: number, minY: number, maxX: number, maxY: number } | null}
   */
  getLatexNodeWorldBounds(id) {
    const entry = this.nodes.get(id);
    const item = this.deps.state.get(id);
    if (!entry || !item || item.deleted || item.type !== 'latex') return null;
    const scale = item.scale || 1;
    const w = entry.el.offsetWidth * scale;
    const h = entry.el.offsetHeight * scale;
    return {
      minX: item.x,
      minY: item.y,
      maxX: item.x + w,
      maxY: item.y + h,
    };
  }

  /**
   * Highlight a committed node with a soft dashed halo while Math Ink is appending to it.
   * @param {string | null} id
   */
  setContinuationId(id) {
    if (this._continuingId === id) return;
    const prev = this._continuingId ? this.nodes.get(this._continuingId) : null;
    if (prev) prev.el.classList.remove('is-ink-continuing');
    this._continuingId = id || null;
    const next = this._continuingId ? this.nodes.get(this._continuingId) : null;
    if (next) next.el.classList.add('is-ink-continuing');
  }

  /**
   * Show lifted drag feedback on a LaTeX node being moved via tap-and-hold in Math Ink.
   * @param {string | null} id
   */
  setDraggingId(id) {
    if (this._draggingId === id) return;
    const prev = this._draggingId ? this.nodes.get(this._draggingId) : null;
    if (prev) prev.el.classList.remove('is-ink-dragging');
    this._draggingId = id || null;
    const next = this._draggingId ? this.nodes.get(this._draggingId) : null;
    if (next) next.el.classList.add('is-ink-dragging');
  }

  /**
   * Subtle 110ms fade-in when ghost-ink snaps into a committed KaTeX node.
   * @param {string} id
   */
  flashCommitted(id) {
    const entry = this.nodes.get(id);
    if (!entry) return;
    entry.el.classList.remove('is-just-committed');
    void entry.el.offsetWidth;
    entry.el.classList.add('is-just-committed');
  }

  /**
   * Measure unscaled rendered KaTeX content dimensions (excluding `.latex-node` padding/border)
   * using a single reused offscreen `.latex-node` inside `#latex-layer`.
   * @param {string} content
   * @param {import('../model/types.js').LatexMode} [mode='math']
   * @returns {{ contentWidth: number, contentHeight: number, nodeHeight: number, padX: number, padY: number } | null}
   */
  measureNaturalSize(content, mode = 'math') {
    if (!content || !this.container) return null;
    if (!this._measureEl) {
      const el = document.createElement('div');
      el.className = 'latex-node is-ink-measure';
      el.setAttribute('aria-hidden', 'true');
      const contentEl = document.createElement('div');
      contentEl.className = 'latex-node-content';
      el.appendChild(contentEl);
      this.container.appendChild(el);
      this._measureEl = el;
      this._measureContentEl = contentEl;
    }

    this._measureEl.dataset.mode = mode === 'mixed' ? 'mixed' : 'math';
    const { html } = renderLatexContent(this.deps.getKatex(), content, mode);
    this._measureContentEl.innerHTML = html || '';

    const katexInner = /** @type {HTMLElement | null} */ (
      this._measureContentEl.querySelector('.katex-html') || this._measureContentEl
    );
    const contentWidth = katexInner.offsetWidth || this._measureContentEl.offsetWidth || 24;
    const contentHeight = katexInner.offsetHeight || this._measureContentEl.offsetHeight || 22;
    const nodeHeight = this._measureEl.offsetHeight || contentHeight + 12;

    return {
      contentWidth,
      contentHeight,
      nodeHeight,
      padX: 11.5,
      padY: 7.5,
    };
  }

  /**
   * List world-space bounding boxes for all active visible LaTeX nodes (used for Math Ink continuation).
   * @returns {Array<{ id: string, item: import('../model/types.js').LatexItem, bounds: { minX: number, minY: number, maxX: number, maxY: number } }>}
   */
  getAllLatexBounds() {
    const out = [];
    for (const id of this.nodes.keys()) {
      const item = this.deps.state.get(id);
      if (!item || item.deleted || item.type !== 'latex') continue;
      const bounds = this.getLatexNodeWorldBounds(id);
      if (bounds) out.push({ id, item, bounds });
    }
    return out;
  }

  /**
   * Find the topmost LaTeX node whose world bounds contain (wx, wy).
   * @param {number} wx
   * @param {number} wy
   * @param {number} [pad=4]
   * @returns {string | null}
   */
  hitTestLatex(wx, wy, pad = 4) {
    const ids = Array.from(this.nodes.keys());
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i];
      const b = this.getLatexNodeWorldBounds(id);
      if (!b) continue;
      if (
        wx >= b.minX - pad &&
        wx <= b.maxX + pad &&
        wy >= b.minY - pad &&
        wy <= b.maxY + pad
      ) {
        return id;
      }
    }
    return null;
  }
}
