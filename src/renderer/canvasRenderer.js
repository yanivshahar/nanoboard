import { resolveColor, resolveStrokeWidth } from '../model/palette.js';
import { getStrokeBounds } from '../model/geometry.js';

/**
 * High-DPI 2D canvas renderer optimized for older phones & desktop:
 * - Caps DPR at 2x (Retina-sharp while cutting GPU fill-rate by >55% on 3x phones).
 * - Renders the dot grid with a cached offscreen tile pattern (1 fillRect vs thousands of arc calls).
 * - Caches committed strokes + grid on an offscreen static canvas so freehand drawing only
 *   blits the cached bitmap + renders the single active draft stroke.
 * - Caches stroke bounding boxes in a WeakMap for O(1) viewport culling.
 */
export class CanvasRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   state: import('../core/state.js').BoardState,
   *   viewport: import('../core/viewport.js').Viewport,
   *   getTheme: () => import('../model/types.js').ThemeMode,
   *   getShowGrid: () => boolean,
   *   getSelectedId: () => string | null,
   * }} deps
   */
  constructor(canvas, deps) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.deps = deps;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this._rafId = 0;
    this._dirty = false;
    this._staticDirty = true;

    // Offscreen cache for static committed layer (grid + committed strokes + selection box)
    this._staticCanvas = document.createElement('canvas');
    this._staticCtx = this._staticCanvas.getContext('2d');

    // Offscreen tile cache for dot grid pattern
    this._gridTile = document.createElement('canvas');
    this._gridTileKey = '';
    /** @type {CanvasPattern | null} */
    this._gridPattern = null;

    /** @type {WeakMap<object, { minX: number, minY: number, maxX: number, maxY: number }>} */
    this._boundsCache = new WeakMap();

    /** @type {import('../model/types.js').StrokeItem | null} */
    this.localDraft = null;
    /** @type {import('../model/types.js').StrokeItem[] | null} */
    this.localInkDraft = null;
    /** @type {Map<string, import('../model/types.js').StrokeItem>} */
    this.remoteDrafts = new Map();

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(canvas);
    this.resize();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    const pw = Math.round(this.width * this.dpr);
    const ph = Math.round(this.height * this.dpr);
    this.canvas.width = pw;
    this.canvas.height = ph;
    this._staticCanvas.width = pw;
    this._staticCanvas.height = ph;
    this._gridTileKey = '';
    this.markStaticDirty();
  }

  /**
   * Mark the committed static layer (grid + committed strokes + selection) dirty.
   */
  markStaticDirty() {
    this._staticDirty = true;
    this.requestRender();
  }

  /**
   * @param {import('../model/types.js').StrokeItem | null} stroke
   */
  setLocalDraft(stroke) {
    this.localDraft = stroke;
    this.requestRender();
  }

  /**
   * Set anchored ghost-ink strokes for the Math Ink tool (drawn subtly above static ink).
   * @param {import('../model/types.js').StrokeItem[] | null} strokes
   */
  setLocalInkDraft(strokes) {
    this.localInkDraft = strokes && strokes.length > 0 ? strokes : null;
    this.requestRender();
  }

  /**
   * @param {string} clientId
   * @param {import('../model/types.js').StrokeItem | null} stroke
   */
  setRemoteDraft(clientId, stroke) {
    if (!stroke) {
      this.remoteDrafts.delete(clientId);
    } else {
      this.remoteDrafts.set(clientId, stroke);
    }
    this.requestRender();
  }

  clearRemoteDrafts() {
    this.remoteDrafts.clear();
    this.requestRender();
  }

  requestRender() {
    if (this._dirty) return;
    this._dirty = true;
    this._rafId = requestAnimationFrame(() => {
      this._dirty = false;
      this._rafId = 0;
      this.render();
    });
  }

  render() {
    const ctx = this.ctx;
    if (!ctx) return;

    const theme = this.deps.getTheme();
    const vp = this.deps.viewport;

    if (this._staticDirty) {
      this._renderStaticLayer(vp, theme);
      this._staticDirty = false;
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this._staticCanvas, 0, 0);

    // Draw only active in-progress strokes on top of the cached static layer
    if (this.localDraft || this.localInkDraft || this.remoteDrafts.size > 0) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.translate(vp.x, vp.y);
      ctx.scale(vp.scale, vp.scale);

      for (const draft of this.remoteDrafts.values()) {
        this._drawStroke(ctx, draft, theme, 0.85);
      }
      if (this.localInkDraft) {
        for (const s of this.localInkDraft) {
          this._drawStroke(ctx, s, theme, 0.55);
        }
      }
      if (this.localDraft) {
        this._drawStroke(ctx, this.localDraft, theme);
      }
    }

    ctx.restore();
  }

  /**
   * @param {import('../core/viewport.js').Viewport} vp
   * @param {import('../model/types.js').ThemeMode} theme
   */
  _renderStaticLayer(vp, theme) {
    const ctx = this._staticCtx;
    if (!ctx) return;

    const selectedId = this.deps.getSelectedId();

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (this.deps.getShowGrid()) {
      this._drawDotGrid(ctx, vp, theme);
    }

    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.scale, vp.scale);

    const pad = 60 / vp.scale;
    const viewMinX = -vp.x / vp.scale - pad;
    const viewMinY = -vp.y / vp.scale - pad;
    const viewMaxX = (this.width - vp.x) / vp.scale + pad;
    const viewMaxY = (this.height - vp.y) / vp.scale + pad;

    let selectedStroke = null;
    for (const item of this.deps.state.getAllActive()) {
      if (item.type !== 'stroke') continue;
      let b = this._boundsCache.get(item);
      if (!b) {
        b = getStrokeBounds(item);
        this._boundsCache.set(item, b);
      }
      if (b.maxX < viewMinX || b.minX > viewMaxX || b.maxY < viewMinY || b.minY > viewMaxY) {
        continue;
      }
      this._drawStroke(ctx, item, theme);
      if (item.id === selectedId) {
        selectedStroke = item;
      }
    }

    if (selectedStroke) {
      this._drawSelectionBox(ctx, selectedStroke, vp.scale, theme);
    }

    ctx.restore();
  }

  /**
   * Renders the dot grid in a single GPU fillRect using a cached offscreen tile pattern.
   * @param {CanvasRenderingContext2D} ctx
   * @param {import('../core/viewport.js').Viewport} vp
   * @param {import('../model/types.js').ThemeMode} theme
   */
  _drawDotGrid(ctx, vp, theme) {
    let spacing = 28;
    while (spacing * vp.scale < 16) spacing *= 2;
    while (spacing * vp.scale > 64) spacing /= 2;

    const screenSpacing = spacing * vp.scale;
    const tilePx = Math.max(8, Math.round(screenSpacing));
    const alpha = Math.min(0.65, Math.max(0.15, (screenSpacing - 12) / 28));
    const alphaKey = Math.round(alpha * 20);
    const radius = Math.min(1.5, Math.max(0.9, vp.scale * 1.1));
    const tileKey = `${theme}|${tilePx}|${alphaKey}|${Math.round(radius * 10)}`;

    if (this._gridTileKey !== tileKey) {
      this._gridTile.width = tilePx;
      this._gridTile.height = tilePx;
      const tctx = this._gridTile.getContext('2d');
      if (tctx) {
        tctx.clearRect(0, 0, tilePx, tilePx);
        tctx.fillStyle =
          theme === 'blackboard'
            ? `rgba(148, 163, 184, ${alpha * 0.45})`
            : `rgba(120, 113, 108, ${alpha * 0.5})`;
        tctx.beginPath();
        tctx.arc(tilePx * 0.5, tilePx * 0.5, radius, 0, Math.PI * 2);
        tctx.fill();
        this._gridPattern = ctx.createPattern(this._gridTile, 'repeat');
        this._gridTileKey = tileKey;
      }
    }

    if (!this._gridPattern) return;

    const offsetX = ((vp.x % tilePx) + tilePx) % tilePx - tilePx * 0.5;
    const offsetY = ((vp.y % tilePx) + tilePx) % tilePx - tilePx * 0.5;

    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.fillStyle = this._gridPattern;
    ctx.fillRect(-offsetX, -offsetY, this.width + tilePx, this.height + tilePx);
    ctx.restore();
  }

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {import('../model/types.js').StrokeItem} stroke
   * @param {import('../model/types.js').ThemeMode} theme
   * @param {number} [opacity=1]
   */
  _drawStroke(ctx, stroke, theme, opacity = 1) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) return;

    const color = resolveColor(stroke.color, theme);
    const baseWidth = resolveStrokeWidth(stroke.size);

    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], baseWidth * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    let avgPressure = 0.5;
    let hasPressure = false;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i][2];
      if (typeof p === 'number' && p > 0 && Math.abs(p - 0.5) > 0.04) {
        hasPressure = true;
        break;
      }
    }
    if (hasPressure) {
      let sum = 0;
      for (let i = 0; i < pts.length; i++) sum += pts[i][2] ?? 0.5;
      avgPressure = sum / pts.length;
    }

    ctx.lineWidth = hasPressure ? baseWidth * (0.65 + avgPressure * 0.7) : baseWidth;

    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    if (pts.length === 2) {
      ctx.lineTo(pts[1][0], pts[1][1]);
    } else {
      for (let i = 1; i < pts.length - 1; i++) {
        const midX = (pts[i][0] + pts[i + 1][0]) * 0.5;
        const midY = (pts[i][1] + pts[i + 1][1]) * 0.5;
        ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0], last[1]);
    }
    ctx.stroke();
    ctx.restore();
  }

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {import('../model/types.js').StrokeItem} stroke
   * @param {number} scale
   * @param {import('../model/types.js').ThemeMode} theme
   */
  _drawSelectionBox(ctx, stroke, scale, theme) {
    const b = this._boundsCache.get(stroke) || getStrokeBounds(stroke);
    const pad = 8 / scale;
    ctx.save();
    ctx.strokeStyle = theme === 'blackboard' ? '#60a5fa' : '#2563eb';
    ctx.lineWidth = 1.5 / scale;
    ctx.setLineDash([5 / scale, 4 / scale]);
    ctx.strokeRect(
      b.minX - pad,
      b.minY - pad,
      Math.max(12 / scale, b.maxX - b.minX + pad * 2),
      Math.max(12 / scale, b.maxY - b.minY + pad * 2)
    );
    ctx.restore();
  }

  destroy() {
    this._resizeObserver.disconnect();
    if (this._rafId) cancelAnimationFrame(this._rafId);
  }
}
