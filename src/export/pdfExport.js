import { getStrokeBounds } from '../model/geometry.js';
import { renderLatexContent } from '../model/latex.js?v=14';
import { PX_PER_MM } from '../model/notebook.js?v=17';
import {
  boundsIntersectsPage,
  buildExportPages,
  computeEffectiveStrokeWidthPx,
  getLatexWorldBounds,
  pickPrimaryPageForBounds,
  resolveExportTheme,
} from './exportCommon.js?v=17';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PRINT_STYLE_ID = 'nanoboard-print-page-style';

/** @type {(() => void) | null} */
let activeCleanup = null;
let exportSeq = 0;
/** @type {string | null} */
let savedDocumentTitle = null;

/**
 * Format finite number cleanly for SVG attributes.
 * @param {number} n
 * @returns {string}
 */
function fmt(n) {
  const safe = Number.isFinite(n) ? n : 0;
  const r = Math.round(safe * 100) / 100;
  return Object.is(r, -0) || r === 0 ? '0' : String(r);
}

/**
 * Create an SVG element with attributes.
 * @param {string} tag
 * @param {Record<string, string | number>} attrs
 */
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * Build an SVG path `d` string for a stroke using exact quadratic midpoints matching CanvasRenderer.
 * @param {Array<[number, number, number]>} pts
 * @param {number} originX
 * @param {number} originY
 * @returns {string}
 */
function strokeToSvgPath(pts, originX, originY) {
  const x0 = pts[0][0] - originX;
  const y0 = pts[0][1] - originY;
  if (pts.length === 2) {
    return `M${fmt(x0)} ${fmt(y0)}L${fmt(pts[1][0] - originX)} ${fmt(pts[1][1] - originY)}`;
  }
  const parts = [`M${fmt(x0)} ${fmt(y0)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const cx = pts[i][0] - originX;
    const cy = pts[i][1] - originY;
    const mx = (pts[i][0] + pts[i + 1][0]) * 0.5 - originX;
    const my = (pts[i][1] + pts[i + 1][1]) * 0.5 - originY;
    parts.push(`Q${fmt(cx)} ${fmt(cy)} ${fmt(mx)} ${fmt(my)}`);
  }
  const last = pts[pts.length - 1];
  parts.push(`L${fmt(last[0] - originX)} ${fmt(last[1] - originY)}`);
  return parts.join('');
}

/**
 * Build the foreground inline `<svg>` layer for a single print page:
 * paper background `<rect>`, ruled/dotted pattern, vector strokes, and page footer.
 * Foreground SVG elements ALWAYS print even when "Background graphics" is unchecked.
 *
 * @param {import('./exportCommon.js').ExportPageSpec} page
 * @param {number} totalPages
 * @param {import('../model/types.js').StrokeItem[]} strokes
 * @param {import('../model/types.js').PaperPattern} pattern
 * @param {ReturnType<typeof resolveExportTheme>} themeInfo
 * @returns {SVGSVGElement}
 */
function buildPageSvg(page, totalPages, strokes, pattern, themeInfo) {
  const { surface, resolveInk } = themeInfo;
  // Scale factor from physical 96-DPI px to viewBox world px (1.0 for A4/A5, >1 for zoomed-out Infinite)
  const patScale = page.worldW / (page.widthMm * PX_PER_MM);

  const svg = svgEl('svg', {
    class: 'print-page-svg',
    viewBox: `0 0 ${fmt(page.worldW)} ${fmt(page.worldH)}`,
    preserveAspectRatio: 'none',
  });
  svg.style.width = `${page.widthMm}mm`;
  svg.style.height = `${page.heightMm}mm`;

  // 1. Full-bleed paper background (foreground rect, never stripped by print drivers)
  svg.appendChild(
    svgEl('rect', {
      x: fmt(-2 * patScale),
      y: fmt(-2 * patScale),
      width: fmt(page.worldW + 4 * patScale),
      height: fmt(page.worldH + 4 * patScale),
      fill: surface.paperBg,
    })
  );

  // 2. Paper pattern (lines or dots)
  if (pattern === 'lines') {
    const step = Math.max(4 * patScale, page.lineSpacingPx);
    const headerGroup = svgEl('g', {
      stroke: surface.exportHeaderRuleHex,
      'stroke-width': fmt(1.2 * patScale),
    });
    headerGroup.appendChild(
      svgEl('line', {
        x1: 0,
        y1: fmt(page.topMarginPx),
        x2: fmt(page.worldW),
        y2: fmt(page.topMarginPx),
      })
    );
    if (surface.doubleHeaderRule) {
      headerGroup.appendChild(
        svgEl('line', {
          x1: 0,
          y1: fmt(page.topMarginPx + 3.2 * patScale),
          x2: fmt(page.worldW),
          y2: fmt(page.topMarginPx + 3.2 * patScale),
        })
      );
    }
    svg.appendChild(headerGroup);

    const ruleParts = [];
    for (
      let y = page.topMarginPx + step;
      y <= page.worldH - page.bottomMarginPx + 0.5;
      y += step
    ) {
      ruleParts.push(`M0 ${fmt(y)}H${fmt(page.worldW)}`);
    }
    if (ruleParts.length > 0) {
      svg.appendChild(
        svgEl('path', {
          d: ruleParts.join(''),
          stroke: surface.exportRuleHex,
          'stroke-width': fmt(1 * patScale),
          fill: 'none',
        })
      );
    }

    if (page.showMarginRule && page.marginRulePx > 0) {
      svg.appendChild(
        svgEl('line', {
          x1: fmt(page.marginRulePx),
          y1: 0,
          x2: fmt(page.marginRulePx),
          y2: fmt(page.worldH),
          stroke: surface.exportMarginHex,
          'stroke-width': fmt(1.3 * patScale),
        })
      );
    }
  } else if (pattern === 'dotted') {
    // Single vector <path> of round-capped micro-segments (1 DOM node per page, zero pattern rasterization)
    const step = Math.max(6 * patScale, page.dotSpacingPx);
    const inset = Math.max(4 * patScale, page.dotInsetPx);
    const dotParts = [];
    for (let y = inset; y <= page.worldH - inset + 0.5; y += step) {
      for (let x = inset; x <= page.worldW - inset + 0.5; x += step) {
        dotParts.push(`M${fmt(x)} ${fmt(y)}h0.01`);
      }
    }
    if (dotParts.length > 0) {
      svg.appendChild(
        svgEl('path', {
          d: dotParts.join(''),
          stroke: surface.exportDotHex,
          'stroke-width': fmt(2.2 * patScale),
          'stroke-linecap': 'round',
          fill: 'none',
        })
      );
    }
  }

  // 3. Vector strokes
  const strokeGroup = svgEl('g', {
    fill: 'none',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });

  for (const s of strokes) {
    const rawPts = s.points;
    if (!Array.isArray(rawPts) || rawPts.length === 0) continue;
    const pts = rawPts.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (pts.length === 0) continue;
    const color = resolveInk(s.color);
    const width = computeEffectiveStrokeWidthPx(pts, s.size);

    if (pts.length === 1) {
      strokeGroup.appendChild(
        svgEl('circle', {
          cx: fmt(pts[0][0] - page.worldX),
          cy: fmt(pts[0][1] - page.worldY),
          r: fmt(width * 0.55),
          fill: color,
          stroke: 'none',
        })
      );
    } else {
      strokeGroup.appendChild(
        svgEl('path', {
          d: strokeToSvgPath(pts, page.worldX, page.worldY),
          stroke: color,
          'stroke-width': fmt(width),
        })
      );
    }
  }
  svg.appendChild(strokeGroup);

  // 4. Subtle page number footer for multi-page notebooks
  if (totalPages > 1) {
    const footer = svgEl('text', {
      x: fmt(page.worldW - 24 * patScale),
      y: fmt(page.worldH - 16 * patScale),
      'text-anchor': 'end',
      'font-size': fmt(11 * patScale),
      'font-family': '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fill: surface.exportFooterHex,
    });
    footer.textContent = `${page.index + 1} / ${totalPages}`;
    svg.appendChild(footer);
  }

  return /** @type {SVGSVGElement} */ (svg);
}

/**
 * Populate `#print-root` with exact mm-sized multipage vector SVG + KaTeX DOM sheets
 * and launch the browser's native Print-to-PDF dialog.
 *
 * @param {{
 *   printRoot: HTMLElement,
 *   roomId?: string,
 *   items: import('../model/types.js').BoardItem[],
 *   config: import('../model/types.js').BoardConfig,
 *   theme: import('../model/types.js').ThemeMode,
 *   katex?: any,
 *   getLatexBounds?: (id: string) => { minX: number, minY: number, maxX: number, maxY: number } | null,
 * }} opts
 * @returns {Promise<{ pageCount: number, offPageCount: number }>}
 */
export async function exportBoardPdf(opts) {
  const mySeq = ++exportSeq;
  if (activeCleanup) {
    activeCleanup();
  }

  const { printRoot } = opts;
  const activeItems = (opts.items || []).filter((i) => i && !i.deleted);
  const pages = buildExportPages(activeItems, opts.config, {
    getLatexBounds: opts.getLatexBounds,
  });
  const firstPage = pages[0];
  const themeInfo = resolveExportTheme(opts.theme);

  // Assign LaTeX nodes to their primary page & strokes to all intersecting pages
  /** @type {Map<number, import('../model/types.js').LatexItem[]>} */
  const latexByPage = new Map(pages.map((_, idx) => [idx, []]));
  let offPageCount = 0;
  for (const item of activeItems) {
    if (item.type !== 'latex') continue;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
    const b = getLatexWorldBounds(item, opts.getLatexBounds);
    const pageIdx = pickPrimaryPageForBounds(b, pages);
    if (pageIdx >= 0) latexByPage.get(pageIdx).push(item);
    else offPageCount++;
  }

  /** @type {Map<number, import('../model/types.js').StrokeItem[]>} */
  const strokesByPage = new Map(pages.map((_, idx) => [idx, []]));
  for (const item of activeItems) {
    if (item.type !== 'stroke') continue;
    if (!Array.isArray(item.points) || item.points.length === 0) continue;
    const finitePts = item.points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (finitePts.length === 0) continue;
    const b = getStrokeBounds({ points: finitePts });
    const pad = computeEffectiveStrokeWidthPx(finitePts, item.size) * 0.5 + 2;
    let placed = false;
    for (let pi = 0; pi < pages.length; pi++) {
      if (boundsIntersectsPage(b, pages[pi], pad)) {
        strokesByPage.get(pi).push(item);
        placed = true;
      }
    }
    if (!placed) offPageCount++;
  }

  // Remove any lingering dynamic @page style before injecting the fresh one
  document.getElementById(PRINT_STYLE_ID)?.remove();
  const pageStyle = document.createElement('style');
  pageStyle.id = PRINT_STYLE_ID;
  pageStyle.textContent = `@page { size: ${firstPage.widthMm}mm ${firstPage.heightMm}mm; margin: 0; }`;
  document.head.appendChild(pageStyle);

  printRoot.innerHTML = '';
  printRoot.removeAttribute('aria-hidden');

  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    const section = document.createElement('section');
    section.className = 'print-page';
    section.style.width = `${page.widthMm}mm`;
    // 0.2mm sub-page height prevents fractional CSS-px rounding from spilling a trailing blank page
    section.style.height = `${page.heightMm - 0.2}mm`;

    // Layer 1: Inline SVG (paper bg + pattern + quadratic-Bézier vector strokes)
    section.appendChild(
      buildPageSvg(page, pages.length, strokesByPage.get(pi) || [], opts.config.pattern, themeInfo)
    );

    // Layer 2: Lockstep-scaled KaTeX DOM nodes (real vector math fonts, selectable text)
    const latexNodes = latexByPage.get(pi) || [];
    if (latexNodes.length > 0) {
      const layer = document.createElement('div');
      layer.className = 'print-latex-layer';
      layer.style.width = `${page.worldW}px`;
      layer.style.height = `${page.worldH}px`;
      const scaleX = (page.widthMm * PX_PER_MM) / page.worldW;
      const scaleY = (page.heightMm * PX_PER_MM) / page.worldH;
      layer.style.transform = `scale(${scaleX}, ${scaleY})`;

      for (const item of latexNodes) {
        const node = document.createElement('div');
        node.className = 'print-latex-node';
        const mode = item.mode === 'mixed' ? 'mixed' : 'math';
        const scale = typeof item.scale === 'number' && item.scale > 0 && Number.isFinite(item.scale) ? item.scale : 1;
        node.dataset.mode = mode;
        node.style.left = `${item.x - page.worldX}px`;
        node.style.top = `${item.y - page.worldY}px`;
        node.style.transform = `scale(${scale})`;
        node.style.color = themeInfo.resolveInk(item.color);
        if (mode === 'mixed' && typeof item.width === 'number' && item.width > 0) {
          node.style.width = `${item.width}px`;
          node.style.maxWidth = 'none';
        }
        const { html } = renderLatexContent(opts.katex, item.content, mode);
        node.innerHTML = html;
        layer.appendChild(node);
      }
      section.appendChild(layer);
    }

    printRoot.appendChild(section);
  }

  // Wait for KaTeX webfonts & layout before invoking native print dialog
  if (document.fonts && document.fonts.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Ignore font readiness rejections
    }
  }
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  // Abort cleanly if a newer export call superseded this one during async awaits
  if (mySeq !== exportSeq) {
    return { pageCount: pages.length, offPageCount };
  }

  if (savedDocumentTitle === null) {
    savedDocumentTitle = document.title;
  }
  const slug = (opts.roomId || 'nanoboard').replace(/[^a-zA-Z0-9_-]/g, '-');
  document.title = `${slug}-notes`;

  let cleaned = false;
  let mql = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (activeCleanup === cleanup) activeCleanup = null;
    window.removeEventListener('afterprint', onAfterPrint);
    window.removeEventListener('pagehide', cleanup);
    if (mql && typeof mql.removeEventListener === 'function') {
      mql.removeEventListener('change', onMediaChange);
    }
    printRoot.innerHTML = '';
    printRoot.setAttribute('aria-hidden', 'true');
    pageStyle.remove();
    if (savedDocumentTitle !== null) {
      document.title = savedDocumentTitle;
      savedDocumentTitle = null;
    }
  };

  const onAfterPrint = () => {
    // Grace delay for iOS/Safari print spooler
    setTimeout(cleanup, 300);
  };

  const onMediaChange = (ev) => {
    if (!ev.matches) setTimeout(cleanup, 300);
  };

  activeCleanup = cleanup;
  window.addEventListener('afterprint', onAfterPrint, { once: true });
  window.addEventListener('pagehide', cleanup, { once: true });
  if (typeof window.matchMedia === 'function') {
    mql = window.matchMedia('print');
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onMediaChange);
    }
  }

  window.print();

  return { pageCount: pages.length, offPageCount };
}
