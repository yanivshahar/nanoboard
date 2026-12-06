import { resolveColor } from '../model/palette.js';
import { renderLatexContent } from '../model/geometry.js';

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
    this.syncViewport();
  }

  syncViewport() {
    this.container.style.transform = this.deps.viewport.getCssTransform();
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
      entry.el.classList.toggle('is-selected', id === selectedId);
    }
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

      const handle = document.createElement('div');
      handle.className = 'latex-resize-handle';
      handle.title = 'Drag to scale';

      el.appendChild(contentEl);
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

    const nextKey = `${Boolean(katex)}|${mode}|${item.content}`;
    if (forceRerender || entry.renderKey !== nextKey) {
      const { html } = renderLatexContent(katex, item.content, mode);
      entry.contentEl.innerHTML = html || '<span class="latex-preview-placeholder">Empty</span>';
      entry.renderKey = nextKey;
    }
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
