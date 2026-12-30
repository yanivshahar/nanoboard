/**
 * Pure, DOM-free geometry and configuration helpers for paper patterns and
 * multi-page A4 / A5 notebook mode (portrait and landscape).
 */

export const CSS_DPI = 96;
export const MM_PER_INCH = 25.4;
export const PX_PER_MM = CSS_DPI / MM_PER_INCH; // 3.779527559...

export const MIN_PAGES = 1;
export const MAX_PAGES = 50;
export const PAGE_GAP_PX = 48;

export const INFINITE_DOT_SPACING_PX = 28;
export const INFINITE_LINE_SPACING_PX = 30;

/** @type {import('./types.js').BoardLayout[]} */
export const BOARD_LAYOUTS = ['infinite', 'a4', 'a5'];

/** @type {import('./types.js').PageOrientation[]} */
export const PAGE_ORIENTATIONS = ['portrait', 'landscape'];

/** @type {import('./types.js').PaperPattern[]} */
export const PAPER_PATTERNS = ['blank', 'dotted', 'lines'];

/** @type {Record<'a4' | 'a5', import('./types.js').PageSpec>} */
export const PAGE_SPECS = {
  a4: {
    id: 'a4',
    label: 'A4',
    widthMm: 210,
    heightMm: 297,
    widthPx: 794,
    heightPx: 1123,
    gapPx: PAGE_GAP_PX,
    dotSpacingPx: 28,
    dotInsetPx: 24,
    lineSpacingPx: 30,
    topMarginPx: 72,
    bottomMarginPx: 36,
    marginRulePx: 82,
    pxPerMm: 794 / 210,
  },
  a5: {
    id: 'a5',
    label: 'A5',
    widthMm: 148,
    heightMm: 210,
    widthPx: 559,
    heightPx: 794,
    gapPx: PAGE_GAP_PX,
    dotSpacingPx: 28,
    dotInsetPx: 20,
    lineSpacingPx: 30,
    topMarginPx: 56,
    bottomMarginPx: 28,
    marginRulePx: 60,
    pxPerMm: 559 / 148,
  },
};

/** @type {Record<'a4' | 'a5', import('./types.js').PageSpec>} */
const LANDSCAPE_SPECS = {
  a4: {
    ...PAGE_SPECS.a4,
    widthMm: PAGE_SPECS.a4.heightMm,
    heightMm: PAGE_SPECS.a4.widthMm,
    widthPx: PAGE_SPECS.a4.heightPx,
    heightPx: PAGE_SPECS.a4.widthPx,
    topMarginPx: 56,
    bottomMarginPx: 28,
    marginRulePx: 82,
    pxPerMm: PAGE_SPECS.a4.heightPx / PAGE_SPECS.a4.heightMm,
  },
  a5: {
    ...PAGE_SPECS.a5,
    widthMm: PAGE_SPECS.a5.heightMm,
    heightMm: PAGE_SPECS.a5.widthMm,
    widthPx: PAGE_SPECS.a5.heightPx,
    heightPx: PAGE_SPECS.a5.widthPx,
    topMarginPx: 44,
    bottomMarginPx: 24,
    marginRulePx: 60,
    pxPerMm: PAGE_SPECS.a5.heightPx / PAGE_SPECS.a5.heightMm,
  },
};

/**
 * @param {any} layout
 * @returns {layout is 'a4' | 'a5'}
 */
export function isNotebookLayout(layout) {
  return layout === 'a4' || layout === 'a5';
}

/**
 * @param {any} value
 * @returns {import('./types.js').BoardLayout}
 */
export function normalizeLayout(value) {
  if (value === 'a4' || value === 'a5' || value === 'infinite') return value;
  return 'infinite';
}

/**
 * @param {any} value
 * @returns {import('./types.js').PageOrientation}
 */
export function normalizeOrientation(value) {
  return value === 'landscape' ? 'landscape' : 'portrait';
}

/**
 * @param {any} value
 * @returns {import('./types.js').PaperPattern}
 */
export function normalizePattern(value) {
  if (value === 'blank' || value === 'dotted' || value === 'lines') return value;
  return 'dotted';
}

/**
 * Cycle to the next paper pattern: blank -> dotted -> lines -> blank.
 * @param {import('./types.js').PaperPattern} pattern
 * @returns {import('./types.js').PaperPattern}
 */
export function nextPattern(pattern) {
  const idx = PAPER_PATTERNS.indexOf(normalizePattern(pattern));
  return PAPER_PATTERNS[(idx + 1) % PAPER_PATTERNS.length];
}

/**
 * Clamp and normalize a page count into [MIN_PAGES, MAX_PAGES].
 * @param {any} value
 * @returns {number}
 */
export function normalizePageCount(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < MIN_PAGES) return MIN_PAGES;
  if (n > MAX_PAGES) return MAX_PAGES;
  return n;
}

/**
 * Create a clean default BoardConfig. `updatedAt: 0` indicates an unconfigured room default
 * so late-joining clients never overwrite an already-configured room over sync.
 * @param {Partial<import('./types.js').BoardConfig>} [overrides]
 * @returns {import('./types.js').BoardConfig}
 */
export function createDefaultBoardConfig(overrides = {}) {
  return {
    layout: normalizeLayout(overrides.layout),
    orientation: normalizeOrientation(overrides.orientation),
    pageCount: normalizePageCount(overrides.pageCount ?? 1),
    pattern: normalizePattern(overrides.pattern),
    updatedAt:
      typeof overrides.updatedAt === 'number' && Number.isFinite(overrides.updatedAt) && overrides.updatedAt >= 0
        ? overrides.updatedAt
        : 0,
    updatedBy: typeof overrides.updatedBy === 'string' ? overrides.updatedBy : '',
  };
}

/**
 * Check whether an unknown value is a structurally valid serialized BoardConfig.
 * @param {any} obj
 * @returns {boolean}
 */
export function isValidBoardConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (obj.layout !== undefined && obj.layout !== 'infinite' && obj.layout !== 'a4' && obj.layout !== 'a5') {
    return false;
  }
  if (obj.orientation !== undefined && obj.orientation !== 'portrait' && obj.orientation !== 'landscape') {
    return false;
  }
  if (obj.pattern !== undefined && obj.pattern !== 'blank' && obj.pattern !== 'dotted' && obj.pattern !== 'lines') {
    return false;
  }
  if (obj.pageCount !== undefined && (!Number.isFinite(Number(obj.pageCount)) || Number(obj.pageCount) < 1)) {
    return false;
  }
  return true;
}

/**
 * Sanitize an incoming/stored BoardConfig object into bounded fields.
 * @param {any} obj
 * @returns {import('./types.js').BoardConfig}
 */
export function sanitizeBoardConfig(obj) {
  if (!obj || typeof obj !== 'object') return createDefaultBoardConfig();
  return createDefaultBoardConfig({
    layout: obj.layout,
    orientation: obj.orientation,
    pageCount: obj.pageCount,
    pattern: obj.pattern,
    updatedAt: obj.updatedAt,
    updatedBy: obj.updatedBy,
  });
}

/**
 * @param {import('./types.js').BoardLayout} layout
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {import('./types.js').PageSpec | null}
 */
export function getPageSpec(layout, orientation = 'portrait') {
  if (!isNotebookLayout(layout)) return null;
  return normalizeOrientation(orientation) === 'landscape' ? LANDSCAPE_SPECS[layout] : PAGE_SPECS[layout];
}

/**
 * Compute world-space rectangle for 0-based `pageIndex`.
 * Pages are centered horizontally around x = 0 and stacked vertically starting at y = 0.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageIndex
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {import('./types.js').PageRect | null}
 */
export function getPageRect(layout, pageIndex, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec || !Number.isFinite(pageIndex) || pageIndex < 0) return null;
  const idx = Math.floor(pageIndex);
  const x = -spec.widthPx / 2;
  const y = idx * (spec.heightPx + spec.gapPx);
  return {
    index: idx,
    x,
    y,
    width: spec.widthPx,
    height: spec.heightPx,
    right: x + spec.widthPx,
    bottom: y + spec.heightPx,
  };
}

/**
 * Return all page rectangles for a notebook layout.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {import('./types.js').PageRect[]}
 */
export function getAllPageRects(layout, pageCount, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec) return [];
  const count = normalizePageCount(pageCount);
  const rects = [];
  for (let i = 0; i < count; i++) {
    rects.push(getPageRect(layout, i, orientation));
  }
  return rects;
}

/**
 * Return the combined bounding rectangle of all pages in a notebook.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number, width: number, height: number } | null}
 */
export function getNotebookBounds(layout, pageCount, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec) return null;
  const count = normalizePageCount(pageCount);
  const minX = -spec.widthPx / 2;
  const maxX = spec.widthPx / 2;
  const minY = 0;
  const maxY = count * spec.heightPx + (count - 1) * spec.gapPx;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: spec.widthPx,
    height: maxY - minY,
  };
}

/**
 * O(1) arithmetic lookup of page indices overlapping a world-space viewport rect.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {{ minX: number, minY: number, maxX: number, maxY: number }} viewRect
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {number[]}
 */
export function getVisiblePageIndices(layout, pageCount, viewRect, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec || !viewRect) return [];
  const halfW = spec.widthPx / 2;
  if (viewRect.maxX < -halfW || viewRect.minX > halfW) return [];

  const count = normalizePageCount(pageCount);
  const stride = spec.heightPx + spec.gapPx;
  const first = Math.max(0, Math.floor(viewRect.minY / stride));
  const last = Math.min(count - 1, Math.floor(viewRect.maxY / stride));
  if (first > last) return [];

  const indices = [];
  for (let i = first; i <= last; i++) {
    const top = i * stride;
    const bottom = top + spec.heightPx;
    if (bottom >= viewRect.minY && top <= viewRect.maxY) {
      indices.push(i);
    }
  }
  return indices;
}

/**
 * Return the 0-based page index containing (wx, wy), or -1 if on the desk/gap.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {number} wx
 * @param {number} wy
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {number}
 */
export function getPageIndexAtPoint(layout, pageCount, wx, wy, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec) return -1;
  const halfW = spec.widthPx / 2;
  if (wx < -halfW || wx > halfW || wy < 0) return -1;
  const stride = spec.heightPx + spec.gapPx;
  const idx = Math.floor(wy / stride);
  const count = normalizePageCount(pageCount);
  if (idx < 0 || idx >= count) return -1;
  const localY = wy - idx * stride;
  return localY <= spec.heightPx ? idx : -1;
}

/**
 * Return the clamped 0-based page index closest to world Y (useful for page indicator & view framing).
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {number} wy
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {number}
 */
export function getNearestPageIndex(layout, pageCount, wy, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  if (!spec) return 0;
  const count = normalizePageCount(pageCount);
  const stride = spec.heightPx + spec.gapPx;
  const idx = Math.floor((wy + spec.gapPx * 0.5) / stride);
  return Math.max(0, Math.min(count - 1, idx));
}

/**
 * Return all 0-based page indices whose rectangle intersects `bounds`.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageCount
 * @param {{ minX: number, minY: number, maxX: number, maxY: number }} bounds
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {number[]}
 */
export function getItemPageIndices(layout, pageCount, bounds, orientation = 'portrait') {
  if (!bounds) return [];
  return getVisiblePageIndices(layout, pageCount, bounds, orientation);
}

/**
 * Convert world coordinates into page-local millimeters (origin at page top-left).
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageIndex
 * @param {number} wx
 * @param {number} wy
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {{ xMm: number, yMm: number } | null}
 */
export function worldToPageMm(layout, pageIndex, wx, wy, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  const rect = getPageRect(layout, pageIndex, orientation);
  if (!spec || !rect) return null;
  return {
    xMm: ((wx - rect.x) / rect.width) * spec.widthMm,
    yMm: ((wy - rect.y) / rect.height) * spec.heightMm,
  };
}

/**
 * Convert page-local millimeters into world coordinates.
 * @param {import('./types.js').BoardLayout} layout
 * @param {number} pageIndex
 * @param {number} xMm
 * @param {number} yMm
 * @param {import('./types.js').PageOrientation} [orientation='portrait']
 * @returns {{ wx: number, wy: number } | null}
 */
export function pageMmToWorld(layout, pageIndex, xMm, yMm, orientation = 'portrait') {
  const spec = getPageSpec(layout, orientation);
  const rect = getPageRect(layout, pageIndex, orientation);
  if (!spec || !rect) return null;
  return {
    wx: rect.x + (xMm / spec.widthMm) * rect.width,
    wy: rect.y + (yMm / spec.heightMm) * rect.height,
  };
}

/**
 * Compute one-way (non-snapping) soft-clamped screen-space pan deltas for wheel scrolling
 * in Notebook Mode.
 * - Stops gently at Page 1 top and last page bottom (with room for "+ Add page").
 * - Never snaps back a user who intentionally panned off-page with Pan / Space+drag.
 * - Suppresses accidental horizontal trackpad drift when the page fits horizontally,
 *   while allowing full horizontal scroll when zoomed in or on wide landscape pages.
 *
 * @param {{
 *   layout: import('./types.js').BoardLayout,
 *   orientation?: import('./types.js').PageOrientation,
 *   pageCount: number,
 *   vpX: number,
 *   vpY: number,
 *   scale: number,
 *   stageWidth: number,
 *   stageHeight: number,
 *   dx: number,
 *   dy: number,
 * }} params
 * @returns {{ dx: number, dy: number } | null} null if layout is not a notebook layout
 */
export function clampNotebookWheelPan({
  layout,
  orientation = 'portrait',
  pageCount,
  vpX,
  vpY,
  scale,
  stageWidth,
  stageHeight,
  dx,
  dy,
}) {
  const spec = getPageSpec(layout, orientation);
  const bounds = getNotebookBounds(layout, pageCount, orientation);
  if (!spec || !bounds || stageWidth <= 0 || stageHeight <= 0 || scale <= 0) return null;

  // Vertical soft bounds (calibrated so "+ Add page" stays visible at bottom of last page)
  const topPad = stageWidth <= 720 ? 60 : 72;
  const bottomPad = stageWidth <= 1240 ? 184 : 140;
  const topLimitY = topPad;
  const bottomLimitY = stageHeight - bottomPad - bounds.maxY * scale;

  let nextY = vpY;
  if (dy !== 0) {
    if (bottomLimitY < topLimitY) {
      if (dy < 0) {
        nextY = vpY <= bottomLimitY ? vpY : Math.max(bottomLimitY, vpY + dy);
      } else {
        nextY = vpY >= topLimitY ? vpY : Math.min(topLimitY, vpY + dy);
      }
    } else if (vpY < topLimitY && dy > 0) {
      nextY = Math.min(topLimitY, vpY + dy);
    } else if (vpY > bottomLimitY && dy < 0) {
      nextY = Math.max(bottomLimitY, vpY + dy);
    }
  }

  // Horizontal soft bounds (locks accidental trackpad X-drift when page fits horizontally)
  const paddingX = stageWidth <= 720 ? 12 : 32;
  const halfW = spec.widthPx * 0.5;
  const xAtLeftEdge = paddingX + halfW * scale;
  const xAtRightEdge = stageWidth - paddingX - halfW * scale;

  let nextX = vpX;
  if (dx !== 0) {
    if (xAtRightEdge < xAtLeftEdge) {
      if (dx < 0) {
        nextX = vpX <= xAtRightEdge ? vpX : Math.max(xAtRightEdge, vpX + dx);
      } else {
        nextX = vpX >= xAtLeftEdge ? vpX : Math.min(xAtLeftEdge, vpX + dx);
      }
    } else if (vpX < xAtLeftEdge && dx > 0) {
      nextX = Math.min(xAtLeftEdge, vpX + dx);
    } else if (vpX > xAtRightEdge && dx < 0) {
      nextX = Math.max(xAtRightEdge, vpX + dx);
    }
  }

  return {
    dx: nextX - vpX,
    dy: nextY - vpY,
  };
}
