import { getStrokeBounds } from '../model/geometry.js';
import {
  PAGE_SPECS,
  PX_PER_MM,
  getAllPageRects,
  getPageSpec,
  isNotebookLayout,
} from '../model/notebook.js?v=17';
import { normalizeTheme, resolveColor, resolveStrokeWidth, resolveSurface } from '../model/palette.js?v=14';

/**
 * @typedef {Object} ExportPageSpec
 * @property {number} index
 * @property {number} worldX
 * @property {number} worldY
 * @property {number} worldW
 * @property {number} worldH
 * @property {number} widthMm
 * @property {number} heightMm
 * @property {number} lineSpacingPx
 * @property {number} topMarginPx
 * @property {number} bottomMarginPx
 * @property {number} marginRulePx
 * @property {number} dotSpacingPx
 * @property {number} dotInsetPx
 * @property {boolean} showMarginRule
 */

/**
 * Mirror CanvasRenderer._drawStroke pressure averaging so exported stroke widths match on-screen ink.
 * @param {Array<[number, number, number]>} points
 * @param {import('../model/types.js').StrokeSize} size
 * @returns {number}
 */
export function computeEffectiveStrokeWidthPx(points, size) {
  const base = resolveStrokeWidth(size);
  if (!points || points.length <= 1) return base;
  let hasPressure = false;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i][2];
    if (typeof p === 'number' && p > 0 && Math.abs(p - 0.5) > 0.04) {
      hasPressure = true;
    }
    sum += typeof p === 'number' ? p : 0.5;
  }
  return hasPressure ? base * (0.65 + (sum / points.length) * 0.7) : base;
}

/**
 * Estimate or query the world-space bounding box of a LaTeX item.
 * @param {import('../model/types.js').LatexItem} item
 * @param {(id: string) => { minX: number, minY: number, maxX: number, maxY: number } | null} [getLatexBounds]
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number }}
 */
export function getLatexWorldBounds(item, getLatexBounds) {
  const live = getLatexBounds?.(item.id);
  if (live && live.maxX > live.minX && live.maxY > live.minY) {
    return live;
  }
  const scale = typeof item.scale === 'number' && item.scale > 0 ? item.scale : 1;
  const estW = (item.mode === 'mixed' ? item.width || 320 : Math.max(80, String(item.content || '').length * 13)) * scale;
  const estH = (item.mode === 'mixed' ? 60 : 48) * scale;
  return {
    minX: item.x,
    minY: item.y,
    maxX: item.x + estW,
    maxY: item.y + estH,
  };
}

/**
 * Build normalized page specs for either Notebook Mode (A4 / A5 multipage)
 * or Infinite Canvas Mode (auto-fit onto A4 portrait/landscape).
 * @param {import('../model/types.js').BoardItem[]} items
 * @param {import('../model/types.js').BoardConfig} config
 * @param {{ getLatexBounds?: (id: string) => { minX: number, minY: number, maxX: number, maxY: number } | null }} [opts]
 * @returns {ExportPageSpec[]}
 */
export function buildExportPages(items, config, opts = {}) {
  if (isNotebookLayout(config.layout)) {
    const spec = getPageSpec(config.layout, config.orientation);
    const rects = getAllPageRects(config.layout, config.pageCount, config.orientation);
    return rects.map((r) => ({
      index: r.index,
      worldX: r.x,
      worldY: r.y,
      worldW: r.width,
      worldH: r.height,
      widthMm: spec.widthMm,
      heightMm: spec.heightMm,
      lineSpacingPx: spec.lineSpacingPx,
      topMarginPx: spec.topMarginPx,
      bottomMarginPx: spec.bottomMarginPx,
      marginRulePx: spec.marginRulePx,
      dotSpacingPx: spec.dotSpacingPx,
      dotInsetPx: spec.dotInsetPx,
      showMarginRule: true,
    }));
  }

  // Infinite Canvas: compute union bounding box of all active items
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    if (!item || item.deleted) continue;
    if (item.type === 'stroke') {
      if (!Array.isArray(item.points) || item.points.length === 0) continue;
      const finitePts = item.points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (finitePts.length === 0) continue;
      const b = getStrokeBounds({ points: finitePts });
      const pad = computeEffectiveStrokeWidthPx(finitePts, item.size) * 0.5 + 4;
      if (b.minX - pad < minX) minX = b.minX - pad;
      if (b.minY - pad < minY) minY = b.minY - pad;
      if (b.maxX + pad > maxX) maxX = b.maxX + pad;
      if (b.maxY + pad > maxY) maxY = b.maxY + pad;
    } else if (item.type === 'latex') {
      if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
      const b = getLatexWorldBounds(item, opts.getLatexBounds);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
  }

  const a4 = PAGE_SPECS.a4;
  if (!Number.isFinite(minX)) {
    // Empty infinite board -> single blank A4 portrait page
    return [
      {
        index: 0,
        worldX: -a4.widthPx / 2,
        worldY: 0,
        worldW: a4.widthPx,
        worldH: a4.heightPx,
        widthMm: a4.widthMm,
        heightMm: a4.heightMm,
        lineSpacingPx: a4.lineSpacingPx,
        topMarginPx: a4.topMarginPx,
        bottomMarginPx: a4.bottomMarginPx,
        marginRulePx: a4.marginRulePx,
        dotSpacingPx: a4.dotSpacingPx,
        dotInsetPx: a4.dotInsetPx,
        showMarginRule: false,
      },
    ];
  }

  const padPx = 48;
  minX -= padPx;
  minY -= padPx;
  maxX += padPx;
  maxY += padPx;

  const contentW = Math.max(80, maxX - minX);
  const contentH = Math.max(80, maxY - minY);
  const isLandscape = contentW > contentH * 1.15;
  const widthMm = isLandscape ? a4.heightMm : a4.widthMm;
  const heightMm = isLandscape ? a4.widthMm : a4.heightMm;

  // Fit content with 10mm margin on each side, capped at 1:1 96-DPI so small equations aren't blown up
  const mmPerPx = Math.min(
    (widthMm - 20) / contentW,
    (heightMm - 20) / contentH,
    1 / PX_PER_MM
  );
  const worldW = widthMm / mmPerPx;
  const worldH = heightMm / mmPerPx;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  // Scale pattern spacings from physical mm so large zoomed-out infinite boards keep clean ~8mm rules/dots
  const pxPerMm = 1 / mmPerPx;

  return [
    {
      index: 0,
      worldX: cx - worldW * 0.5,
      worldY: cy - worldH * 0.5,
      worldW,
      worldH,
      widthMm,
      heightMm,
      lineSpacingPx: (a4.lineSpacingPx / a4.pxPerMm) * pxPerMm,
      topMarginPx: 10 * pxPerMm,
      bottomMarginPx: 10 * pxPerMm,
      marginRulePx: 0,
      dotSpacingPx: (a4.dotSpacingPx / a4.pxPerMm) * pxPerMm,
      dotInsetPx: 6 * pxPerMm,
      showMarginRule: false,
    },
  ];
}

/**
 * Test if a bounding box overlaps a page rectangle (with optional padding in world px).
 * @param {{ minX: number, minY: number, maxX: number, maxY: number }} bounds
 * @param {ExportPageSpec} page
 * @param {number} [pad=0]
 * @returns {boolean}
 */
export function boundsIntersectsPage(bounds, page, pad = 0) {
  return (
    bounds.maxX >= page.worldX - pad &&
    bounds.minX <= page.worldX + page.worldW + pad &&
    bounds.maxY >= page.worldY - pad &&
    bounds.minY <= page.worldY + page.worldH + pad
  );
}

/**
 * Assign each LaTeX node to at most one page (largest overlap area) so equations
 * spanning a boundary are never duplicated across two pages.
 * Returns -1 if the node lies completely outside all pages.
 * @param {{ minX: number, minY: number, maxX: number, maxY: number }} bounds
 * @param {ExportPageSpec[]} pages
 * @returns {number}
 */
export function pickPrimaryPageForBounds(bounds, pages) {
  let bestIdx = -1;
  let bestArea = 0;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const ox = Math.max(0, Math.min(bounds.maxX, p.worldX + p.worldW) - Math.max(bounds.minX, p.worldX));
    const oy = Math.max(0, Math.min(bounds.maxY, p.worldY + p.worldH) - Math.max(bounds.minY, p.worldY));
    const area = ox * oy;
    if (area > bestArea) {
      bestArea = area;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Resolve export surface and ink palette from theme.
 * @param {import('../model/types.js').ThemeMode} theme
 */
export function resolveExportTheme(theme) {
  const normalized = normalizeTheme(theme);
  const surface = resolveSurface(normalized);
  return {
    theme: normalized,
    surface,
    resolveInk: (key) => resolveColor(key, normalized),
  };
}

/**
 * Trigger a browser download for a UTF-8 text file (`.tex`, `.json`, etc.).
 * @param {string} filename
 * @param {string} content
 * @param {string} [mime='text/plain;charset=utf-8']
 */
export function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
