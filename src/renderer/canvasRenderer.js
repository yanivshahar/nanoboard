import { resolveColor, resolveStrokeWidth, resolveSurface } from '../model/palette.js?v=14';
import { getStrokeBounds } from '../model/geometry.js';
import {
  INFINITE_DOT_SPACING_PX,
  INFINITE_LINE_SPACING_PX,
  getPageRect,
  getPageSpec,
  getVisiblePageIndices,
  isNotebookLayout,
} from '../model/notebook.js?v=17';

/**
 * High-DPI 2D canvas renderer optimized for older phones & desktop:
 * - Caps DPR at 2x (Retina-sharp while cutting GPU fill-rate by >55% on 3x phones).
 * - Renders dot grids with cached offscreen tile patterns (zero pinch-zoom tile thrashing in notebook mode).
 * - Renders notebook sheets with O(1) page culling and blur-free layered fillRect shadows.
 * - Caches committed strokes + paper/pages on an offscreen static canvas so freehand drawing only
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
   *   getConfig: () => import('../model/types.js').BoardConfig,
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

    // Offscreen cache for static committed layer (desk/pages/pattern + committed strokes + selection box)
    this._staticCanvas = document.createElement('canvas');
    this._staticCtx = this._staticCanvas.getContext('2d');

    // Offscreen tile cache for infinite screen-space dot grid
    this._gridTile = document.createElement('canvas');
    this._gridTileKey = '';
    /** @type {CanvasPattern | null} */
    this._gridPattern = null;

    // Offscreen oversampled tile cache for world-space notebook dot grid (zero pinch-zoom thrashing)
    this._nbDotTile = document.createElement('canvas');
    this._nbDotTileKey = '';
    /** @type {CanvasPattern | null} */
    this._nbDotPattern = null;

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
    this._nbDotTileKey = '';
    this.markStaticDirty();
  }

  /**
   * Mark the committed static layer dirty.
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
    const config = this.deps.getConfig();
    const vp = this.deps.viewport;

    if (this._staticDirty) {
      this._renderStaticLayer(vp, theme, config);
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
   * @param {import('../model/types.js').BoardConfig} config
   */
  _renderStaticLayer(vp, theme, config) {
    const ctx = this._staticCtx;
    if (!ctx) return;

    const surface = resolveSurface(theme);
    const selectedId = this.deps.getSelectedId();

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const pad = 60 / vp.scale;
    const viewMinX = -vp.x / vp.scale - pad;
    const viewMinY = -vp.y / vp.scale - pad;
    const viewMaxX = (this.width - vp.x) / vp.scale + pad;
    const viewMaxY = (this.height - vp.y) / vp.scale + pad;

    if (isNotebookLayout(config.layout)) {
      this._drawNotebookSheets(ctx, vp, theme, surface, config, {
        minX: viewMinX,
        minY: viewMinY,
        maxX: viewMaxX,
        maxY: viewMaxY,
      });
    } else if (config.pattern === 'dotted') {
      this._drawInfiniteDotGrid(ctx, vp, theme, surface);
    } else if (config.pattern === 'lines') {
      this._drawInfiniteRuledLines(ctx, vp, surface);
    }

    ctx.translate(vp.x, vp.y);
    ctx.scale(vp.scale, vp.scale);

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
      this._drawSelectionBox(ctx, selectedStroke, vp.scale, surface);
    }

    ctx.restore();
  }

  /**
   * Render visible A4 / A5 notebook sheets with blur-free elevation shadows,
   * crisp hairlines, and physical world-locked paper patterns.
   */
  _drawNotebookSheets(ctx, vp, theme, surface, config, viewRect) {
    const spec = getPageSpec(config.layout, config.orientation);
    if (!spec) return;

    // Desk backdrop
    ctx.fillStyle = surface.deskBg;
    ctx.fillRect(0, 0, this.width, this.height);

    const visibleIndices = getVisiblePageIndices(config.layout, config.pageCount, viewRect, config.orientation);
    if (visibleIndices.length === 0) return;

    for (const idx of visibleIndices) {
      const page = getPageRect(config.layout, idx, config.orientation);
      if (!page) continue;

      const sx = page.x * vp.scale + vp.x;
      const sy = page.y * vp.scale + vp.y;
      const sw = page.width * vp.scale;
      const sh = page.height * vp.scale;

      // Mobile-fast layered elevation shadow (no GPU-stalling shadowBlur)
      const sSoft = Math.max(2, Math.min(8, 6 * vp.scale));
      const sCore = Math.max(1, Math.min(4, 2.5 * vp.scale));
      ctx.fillStyle = surface.shadowSoft;
      ctx.fillRect(sx - sSoft * 0.35, sy + sSoft * 0.85, sw + sSoft * 0.7, sh + sSoft * 0.55);
      ctx.fillStyle = surface.shadowCore;
      ctx.fillRect(sx + sCore * 0.2, sy + sCore, sw, sh);

      // Paper sheet fill
      ctx.fillStyle = surface.paperBg;
      ctx.fillRect(sx, sy, sw, sh);

      // Page-clipped paper pattern (physical world spacing, never doubles/halves)
      if (config.pattern === 'lines') {
        this._drawPageRuledLines(ctx, vp, surface, spec, page, sx, sy, sw, sh);
      } else if (config.pattern === 'dotted') {
        this._drawPageDotGrid(ctx, vp, theme, surface, spec, page);
      }

      // Crisp 1px sheet outline
      ctx.strokeStyle = surface.paperBorder;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(sx) + 0.5, Math.round(sy) + 0.5, Math.round(sw), Math.round(sh));

      // Quiet page label in the desk gutter above top-left corner (only when gutter fits cleanly)
      if (spec.gapPx * vp.scale >= 22) {
        ctx.fillStyle = surface.pageLabelColor;
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'left';
        ctx.fillText(`Page ${idx + 1}`, Math.round(sx) + 2, Math.round(sy) - 6);
      }
    }
  }

  /**
   * Batched horizontal ruled lines + optional header & left margin rule for a single visible notebook page.
   */
  _drawPageRuledLines(ctx, vp, surface, spec, page, sx, sy, sw, sh) {
    const screenSpacing = spec.lineSpacingPx * vp.scale;
    if (screenSpacing < 4.5) return;

    const fade = Math.min(1, Math.max(0.25, (screenSpacing - 4.5) / 10));
    const leftX = Math.max(0, sx);
    const rightX = Math.min(this.width, sx + sw);
    if (rightX <= leftX) return;

    ctx.save();
    ctx.globalAlpha = fade;

    // Header rule (classic double rule on yellow legal pad)
    const headerY = (page.y + spec.topMarginPx) * vp.scale + vp.y;
    if (headerY >= -4 && headerY <= this.height + 4) {
      ctx.strokeStyle = surface.headerLineRgba;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const hy = Math.round(headerY) + 0.5;
      ctx.moveTo(leftX, hy);
      ctx.lineTo(rightX, hy);
      if (surface.doubleHeaderRule && vp.scale >= 0.45) {
        const hy2 = hy + Math.max(2, Math.round(3 * vp.scale));
        ctx.moveTo(leftX, hy2);
        ctx.lineTo(rightX, hy2);
      }
      ctx.stroke();
    }

    // Horizontal writing rules (single batched stroke call for the entire page)
    const firstRuleWorldY = page.y + spec.topMarginPx + spec.lineSpacingPx;
    const lastRuleWorldY = page.bottom - spec.bottomMarginPx;

    ctx.strokeStyle = surface.lineRgba;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let wy = firstRuleWorldY; wy <= lastRuleWorldY + 0.5; wy += spec.lineSpacingPx) {
      const syLine = wy * vp.scale + vp.y;
      if (syLine < -2 || syLine > this.height + 2) continue;
      const py = Math.round(syLine) + 0.5;
      ctx.moveTo(leftX, py);
      ctx.lineTo(rightX, py);
    }
    ctx.stroke();

    // Vertical left margin rule
    const marginScreenX = (page.x + spec.marginRulePx) * vp.scale + vp.x;
    if (marginScreenX >= sx && marginScreenX <= sx + sw && marginScreenX >= -2 && marginScreenX <= this.width + 2) {
      const mx = Math.round(marginScreenX) + 0.5;
      ctx.strokeStyle = surface.marginRgba;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx, Math.max(0, sy));
      ctx.lineTo(mx, Math.min(this.height, sy + sh));
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * World-space oversampled dot tile pattern for notebook sheets:
   * 1 GPU fillRect per page, zero subpixel drift across page height, zero tile reallocation during pinch-zoom.
   */
  _drawPageDotGrid(ctx, vp, theme, surface, spec, page) {
    const screenSpacing = spec.dotSpacingPx * vp.scale;
    if (screenSpacing < 6) return;

    const tileRes = 56; // 2x oversampled tile for 28px world dot spacing
    const key = `${theme}|${spec.dotSpacingPx}`;
    if (this._nbDotTileKey !== key) {
      this._nbDotTile.width = tileRes;
      this._nbDotTile.height = tileRes;
      const tctx = this._nbDotTile.getContext('2d');
      if (tctx) {
        tctx.clearRect(0, 0, tileRes, tileRes);
        tctx.fillStyle = `rgba(${surface.dotRgb}, ${surface.dotAlpha})`;
        tctx.beginPath();
        tctx.arc(tileRes * 0.5, tileRes * 0.5, 2.3, 0, Math.PI * 2);
        tctx.fill();
        this._nbDotPattern = ctx.createPattern(this._nbDotTile, 'repeat');
        this._nbDotTileKey = key;
      }
    }
    if (!this._nbDotPattern) return;

    const fade = Math.min(1, Math.max(0.2, (screenSpacing - 6) / 12));
    const inset = spec.dotInsetPx;
    const ix = (page.x + inset) * vp.scale + vp.x;
    const iy = (page.y + inset) * vp.scale + vp.y;
    const iw = (page.width - inset * 2) * vp.scale;
    const ih = (page.height - inset * 2) * vp.scale;
    if (iw <= 0 || ih <= 0) return;

    ctx.save();
    ctx.globalAlpha = fade;
    if (typeof this._nbDotPattern.setTransform === 'function' && typeof DOMMatrix === 'function') {
      const tileScale = screenSpacing / tileRes;
      const cols = Math.floor((page.width - inset * 2) / spec.dotSpacingPx);
      const rows = Math.floor((page.height - inset * 2) / spec.dotSpacingPx);
      const dotPad = Math.min(screenSpacing * 0.4, 2.5 * tileScale + 1);
      this._nbDotPattern.setTransform(
        new DOMMatrix().translate(ix - screenSpacing * 0.5, iy - screenSpacing * 0.5).scale(tileScale, tileScale)
      );
      ctx.fillStyle = this._nbDotPattern;
      ctx.fillRect(
        ix - dotPad,
        iy - dotPad,
        cols * screenSpacing + dotPad * 2,
        rows * screenSpacing + dotPad * 2
      );
    } else {
      // Fallback for environments without DOMMatrix
      ctx.fillStyle = `rgba(${surface.dotRgb}, ${surface.dotAlpha})`;
      const r = Math.max(0.8, Math.min(1.5, vp.scale * 1.15));
      for (let wy = page.y + inset; wy <= page.bottom - inset; wy += spec.dotSpacingPx) {
        const py = wy * vp.scale + vp.y;
        if (py < -2 || py > this.height + 2) continue;
        for (let wx = page.x + inset; wx <= page.right - inset; wx += spec.dotSpacingPx) {
          const px = wx * vp.scale + vp.x;
          if (px < -2 || px > this.width + 2) continue;
          ctx.fillRect(px - r * 0.5, py - r * 0.5, r, r);
        }
      }
    }
    ctx.restore();
  }

  /**
   * Renders the infinite-canvas dot grid in a single GPU fillRect using a cached offscreen tile pattern.
   */
  _drawInfiniteDotGrid(ctx, vp, theme, surface) {
    let spacing = INFINITE_DOT_SPACING_PX;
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
        tctx.fillStyle = `rgba(${surface.dotRgb}, ${alpha * surface.dotAlpha * 1.15})`;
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
   * Renders crisp horizontal ruled lines across the infinite canvas in a single batched path.
   */
  _drawInfiniteRuledLines(ctx, vp, surface) {
    let spacing = INFINITE_LINE_SPACING_PX;
    while (spacing * vp.scale < 18) spacing *= 2;
    while (spacing * vp.scale > 76) spacing /= 2;

    const firstWorldY = Math.floor(-vp.y / vp.scale / spacing) * spacing;
    const maxWorldY = (this.height - vp.y) / vp.scale + spacing;

    ctx.save();
    ctx.strokeStyle = surface.lineRgba;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let wy = firstWorldY; wy <= maxWorldY; wy += spacing) {
      const sy = Math.round(wy * vp.scale + vp.y) + 0.5;
      if (sy < -1 || sy > this.height + 1) continue;
      ctx.moveTo(0, sy);
      ctx.lineTo(this.width, sy);
    }
    ctx.stroke();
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
   * @param {ReturnType<typeof resolveSurface>} surface
   */
  _drawSelectionBox(ctx, stroke, scale, surface) {
    const b = this._boundsCache.get(stroke) || getStrokeBounds(stroke);
    const pad = 8 / scale;
    ctx.save();
    ctx.strokeStyle = surface.selectionColor;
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
