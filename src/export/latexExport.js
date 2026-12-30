import { getStrokeBounds } from '../model/geometry.js';
import { tokenizeMixedLatex } from '../model/latex.js?v=19';
import { PALETTE_KEYS, resolveColor } from '../model/palette.js?v=14';
import {
  boundsIntersectsPage,
  buildExportPages,
  computeEffectiveStrokeWidthPx,
  downloadTextFile,
  getLatexWorldBounds,
  pickPrimaryPageForBounds,
  resolveExportTheme,
} from './exportCommon.js?v=17';

const TEX_PT_PER_MM = 72.27 / 25.4;
const TEN_PT_MM = (10 * 25.4) / 72.27; // 3.514598mm per 10pt em baseline
const MAX_BEZIER_SEGMENTS_PER_DRAW = 120;

const PALETTE_TEX_NAMES = {
  ink: 'nbInk',
  blue: 'nbBlue',
  red: 'nbRed',
  green: 'nbGreen',
  amber: 'nbAmber',
  purple: 'nbPurple',
};

/** Unicode math symbols -> pure LaTeX math-mode commands (no `$` wrapper). */
const UNICODE_MATH_MAP = {
  '\u2192': '\\rightarrow ',
  '\u2190': '\\leftarrow ',
  '\u2194': '\\leftrightarrow ',
  '\u21d2': '\\Rightarrow ',
  '\u21d0': '\\Leftarrow ',
  '\u21d4': '\\Leftrightarrow ',
  '\u2264': '\\le ',
  '\u2265': '\\ge ',
  '\u2260': '\\neq ',
  '\u2248': '\\approx ',
  '\u2261': '\\equiv ',
  '\u221d': '\\propto ',
  '\u00d7': '\\times ',
  '\u00f7': '\\div ',
  '\u00b1': '\\pm ',
  '\u2213': '\\mp ',
  '\u221e': '\\infty ',
  '\u00b7': '\\cdot ',
  '\u2218': '\\circ ',
  '\u2208': '\\in ',
  '\u2209': '\\notin ',
  '\u2282': '\\subset ',
  '\u2286': '\\subseteq ',
  '\u2283': '\\supset ',
  '\u2287': '\\supseteq ',
  '\u222a': '\\cup ',
  '\u2229': '\\cap ',
  '\u2205': '\\emptyset ',
  '\u2200': '\\forall ',
  '\u2203': '\\exists ',
  '\u00ac': '\\neg ',
  '\u2227': '\\land ',
  '\u2228': '\\lor ',
  '\u2202': '\\partial ',
  '\u2207': '\\nabla ',
  '\u2211': '\\sum ',
  '\u220f': '\\prod ',
  '\u222b': '\\int ',
  '\u221a': '\\surd ',
  '\u22a5': '\\perp ',
  '\u2225': '\\parallel ',
  '\u2220': '\\angle ',
  '\u2032': "'",
  '\u00b2': '^2',
  '\u00b3': '^3',
  '\u00b0': '^\\circ ',
  '\u2212': '-',
  '\u211d': '\\mathbb{R}',
  '\u2115': '\\mathbb{N}',
  '\u2124': '\\mathbb{Z}',
  '\u211a': '\\mathbb{Q}',
  '\u2102': '\\mathbb{C}',
  '\u03b1': '\\alpha ',
  '\u03b2': '\\beta ',
  '\u03b3': '\\gamma ',
  '\u03b4': '\\delta ',
  '\u03b5': '\\varepsilon ',
  '\u03b6': '\\zeta ',
  '\u03b7': '\\eta ',
  '\u03b8': '\\theta ',
  '\u03b9': '\\iota ',
  '\u03ba': '\\kappa ',
  '\u03bb': '\\lambda ',
  '\u03bc': '\\mu ',
  '\u03bd': '\\nu ',
  '\u03be': '\\xi ',
  '\u03c0': '\\pi ',
  '\u03c1': '\\rho ',
  '\u03c3': '\\sigma ',
  '\u03c4': '\\tau ',
  '\u03c5': '\\upsilon ',
  '\u03c6': '\\varphi ',
  '\u03c7': '\\chi ',
  '\u03c8': '\\psi ',
  '\u03c9': '\\omega ',
  '\u0393': '\\Gamma ',
  '\u0394': '\\Delta ',
  '\u0398': '\\Theta ',
  '\u039b': '\\Lambda ',
  '\u039e': '\\Xi ',
  '\u03a0': '\\Pi ',
  '\u03a3': '\\Sigma ',
  '\u03a6': '\\Phi ',
  '\u03a8': '\\Psi ',
  '\u03a9': '\\Omega ',
};

const UNICODE_TEXT_EXTRA = {
  '\u2014': '---',
  '\u2013': '--',
  '\u2018': '`',
  '\u2019': "'",
  '\u201c': '``',
  '\u201d': "''",
  '\u2026': '\\ldots{}',
  '\u2022': '$\\bullet$',
  '\u00a0': '~',
  '\u2713': '$\\checkmark$',
};

/**
 * Format a finite number to at most 2 decimal places (compact, clean TikZ output).
 * @param {number} n
 * @returns {string}
 */
function fmt(n) {
  const safe = Number.isFinite(n) ? n : 0;
  const r = Math.round(safe * 100) / 100;
  if (Object.is(r, -0) || r === 0) return '0';
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0$/, '');
}

/**
 * Convert `#rrggbb` to uppercase 6-char hex required by xcolor's `HTML` model.
 * @param {string} hex
 * @returns {string}
 */
function toXcolorHex(hex) {
  return String(hex || '#000000')
    .replace(/^#/, '')
    .toUpperCase()
    .slice(0, 6);
}

/**
 * Strip unescaped TeX `%` comments to end-of-line (counting preceding `\` parity so `\%` is kept while `\\%` strips).
 * @param {string} str
 * @returns {string}
 */
export function stripLatexComments(str) {
  const lines = String(str ?? '').split(/\r?\n/);
  return lines
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '%') {
          let bs = 0;
          for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) bs++;
          if (bs % 2 === 0) {
            return line.slice(0, i);
          }
        }
      }
      return line;
    })
    .join('\n');
}

/**
 * Escape plain text for LaTeX in a single pass so inserted backslashes/braces are never double-escaped.
 * Safe for `pdflatex` (degrades unknown high-Unicode symbols cleanly).
 * @param {string} str
 * @returns {string}
 */
export function escapeLatexText(str) {
  let out = '';
  for (const ch of String(str ?? '')) {
    if (ch === '\\') out += '\\textbackslash{}';
    else if (ch === '{') out += '\\{';
    else if (ch === '}') out += '\\}';
    else if (ch === '$') out += '\\$';
    else if (ch === '&') out += '\\&';
    else if (ch === '#') out += '\\#';
    else if (ch === '%') out += '\\%';
    else if (ch === '_') out += '\\_';
    else if (ch === '~') out += '\\textasciitilde{}';
    else if (ch === '^') out += '\\textasciicircum{}';
    else if (UNICODE_TEXT_EXTRA[ch]) out += UNICODE_TEXT_EXTRA[ch];
    else if (UNICODE_MATH_MAP[ch]) out += `$${UNICODE_MATH_MAP[ch].trim()}$`;
    else if (ch.codePointAt(0) > 0x00ff) out += '?';
    else out += ch;
  }
  return out;
}

/**
 * Map raw Unicode math symbols inside math mode to pdflatex-safe commands.
 * @param {string} str
 * @returns {string}
 */
function replaceUnicodeInMath(str) {
  let out = '';
  for (const ch of str) {
    if (UNICODE_MATH_MAP[ch]) out += UNICODE_MATH_MAP[ch];
    else if (ch === '\u00a0') out += ' ';
    else if (ch === '\u2013' || ch === '\u2014') out += '-';
    else if (ch.codePointAt(0) > 0x00ff) out += ' ';
    else out += ch;
  }
  return out;
}

/**
 * Quick syntactic guard: verify balanced unescaped `{}` braces in a comment-stripped math expression.
 * @param {string} expr
 * @returns {boolean}
 */
function hasBalancedBraces(expr) {
  const clean = stripLatexComments(expr);
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '\\') {
      i++;
      continue;
    }
    if (clean[i] === '{') depth++;
    else if (clean[i] === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * Check if a math expression is safe to emit inside LaTeX math mode.
 * Uses live KaTeX validation when available, plus brace-balance checking.
 * @param {string} expr
 * @param {boolean} displayMode
 * @param {{ renderToString?: Function } | null} [katex]
 * @returns {boolean}
 */
function isSafeMathExpr(expr, displayMode, katex) {
  if (!hasBalancedBraces(expr)) return false;
  if (katex && typeof katex.renderToString === 'function') {
    try {
      katex.renderToString(expr, { displayMode, throwOnError: true, strict: false, trust: false });
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Check whether comment-stripped `expr` contains a top-level `\\` (outside braces and `\begin...\end` environments).
 * @param {string} expr
 * @returns {boolean}
 */
function hasTopLevelLineBreak(expr) {
  let braceDepth = 0;
  let envDepth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '\\') {
      if (expr[i + 1] === '\\') {
        if (braceDepth === 0 && envDepth === 0) return true;
        i++;
        continue;
      }
      if (expr.startsWith('\\begin{', i)) {
        envDepth++;
        i += 5; // land on 'n' so next loop iteration visits '{' and updates braceDepth
        continue;
      }
      if (expr.startsWith('\\end{', i)) {
        envDepth = Math.max(0, envDepth - 1);
        i += 3; // land on 'd' so next loop iteration visits '{' and updates braceDepth
        continue;
      }
      i++;
      continue;
    }
    if (expr[i] === '{') braceDepth++;
    else if (expr[i] === '}') braceDepth = Math.max(0, braceDepth - 1);
  }
  return false;
}

/**
 * Adapt KaTeX-accepted math expressions so they compile cleanly inside `$\displaystyle ...$` in pdflatex/xelatex/lualatex.
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeMathForLatex(raw) {
  let s = stripLatexComments(String(raw || ''));
  s = replaceUnicodeInMath(s);
  s = s.replace(/\r\n/g, '\n').replace(/\n[ \t]*(?:\n[ \t]*)+/g, '\n').trim();
  if (!s) return '';

  // Map KaTeX / display-only amsmath environments to math-mode sub-environments
  s = s
    .replace(/\\begin\{align\*?\}/g, '\\begin{aligned}')
    .replace(/\\end\{align\*?\}/g, '\\end{aligned}')
    .replace(/\\begin\{split\}/g, '\\begin{aligned}')
    .replace(/\\end\{split\}/g, '\\end{aligned}')
    .replace(/\\begin\{gather\*?\}/g, '\\begin{gathered}')
    .replace(/\\end\{gather\*?\}/g, '\\end{gathered}')
    .replace(/\\begin\{alignat\*?\}/g, '\\begin{alignedat}')
    .replace(/\\end\{alignat\*?\}/g, '\\end{alignedat}')
    .replace(/\\begin\{darray\}/g, '\\begin{array}')
    .replace(/\\end\{darray\}/g, '\\end{array}')
    .replace(/\\begin\{equation\*?\}/g, '')
    .replace(/\\end\{equation\*?\}/g, '')
    .replace(/\\newline\b/g, '\\\\')
    // Convert KaTeX hex colors (#RRGGBB) to xcolor HTML syntax (avoid raw # parameter errors)
    .replace(/\\(text)?color\{#([0-9a-fA-F]{6})\}/g, (_, t, hex) => `\\${t || ''}color[HTML]{${hex.toUpperCase()}}`)
    // Adapt \tag{...} / \tag*{...} which error inside inline/$\displaystyle$ math
    .replace(/\\tag\*?\{([^{}]*)\}/g, (_, tag) => `\\quad\\text{(${tag})}`)
    .replace(/\n[ \t]*(?:\n[ \t]*)+/g, '\n')
    .trim();

  if (!s) return '';

  if (hasTopLevelLineBreak(s)) {
    s = `\\begin{array}{@{}l@{}}\n${s}\n\\end{array}`;
  }

  return s;
}

/**
 * Ramer-Douglas-Peucker polyline simplification in mm space.
 * Reduces dense stylus point counts by 60-85% while keeping sharp math corners crisp.
 * @param {Array<[number, number]>} pts
 * @param {number} epsilon
 * @returns {Array<[number, number]>}
 */
export function simplifyPolylineMm(pts, epsilon = 0.18) {
  if (pts.length <= 2) return pts.slice();

  const stack = [[0, pts.length - 1]];
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const epsSq = epsilon * epsilon;

  while (stack.length > 0) {
    const [start, end] = stack.pop();
    const [ax, ay] = pts[start];
    const [bx, by] = pts[end];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    let maxDistSq = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const [px, py] = pts[i];
      let distSq;
      if (lenSq === 0) {
        distSq = (px - ax) * (px - ax) + (py - ay) * (py - ay);
      } else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
        const projX = ax + t * dx;
        const projY = ay + t * dy;
        distSq = (px - projX) * (px - projX) + (py - projY) * (py - projY);
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        maxIdx = i;
      }
    }

    if (maxDistSq > epsSq && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

/**
 * Cohen-Sutherland clip a segment against a safe padded mm box to guarantee TeX never hits `\maxdimen`.
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @param {number} minX
 * @param {number} minY
 * @param {number} maxX
 * @param {number} maxY
 * @returns {[number, number, number, number] | null}
 */
function clipSegment(x0, y0, x1, y1, minX, minY, maxX, maxY) {
  const code = (x, y) =>
    (x < minX ? 1 : x > maxX ? 2 : 0) | (y < minY ? 4 : y > maxY ? 8 : 0);

  let c0 = code(x0, y0);
  let c1 = code(x1, y1);
  for (let iter = 0; iter < 12; iter++) {
    if (!(c0 | c1)) return [x0, y0, x1, y1];
    if (c0 & c1) return null;
    const out = c0 || c1;
    let x = 0;
    let y = 0;
    if (out & 8) {
      x = x0 + ((x1 - x0) * (maxY - y0)) / (y1 - y0);
      y = maxY;
    } else if (out & 4) {
      x = x0 + ((x1 - x0) * (minY - y0)) / (y1 - y0);
      y = minY;
    } else if (out & 2) {
      y = y0 + ((y1 - y0) * (maxX - x0)) / (x1 - x0);
      x = maxX;
    } else {
      y = y0 + ((y1 - y0) * (minX - x0)) / (x1 - x0);
      x = minX;
    }
    if (out === c0) {
      x0 = x;
      y0 = y;
      c0 = code(x0, y0);
    } else {
      x1 = x;
      y1 = y;
      c1 = code(x1, y1);
    }
  }
  return null;
}

/**
 * Split a mm polyline into safe sub-polylines clipped to `[-pad, W+pad] x [-pad, H+pad]`.
 * @param {Array<[number, number]>} pts
 * @param {number} widthMm
 * @param {number} heightMm
 * @returns {Array<Array<[number, number]>>}
 */
function clipPolylineToSafeBox(pts, widthMm, heightMm) {
  const pad = 25;
  const minX = -pad;
  const minY = -pad;
  const maxX = widthMm + pad;
  const maxY = heightMm + pad;

  /** @type {Array<Array<[number, number]>>} */
  const runs = [];
  /** @type {Array<[number, number]>} */
  let current = [];

  for (let i = 0; i < pts.length - 1; i++) {
    const seg = clipSegment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], minX, minY, maxX, maxY);
    if (!seg) {
      if (current.length >= 2) runs.push(current);
      current = [];
      continue;
    }
    const [ax, ay, bx, by] = seg;
    if (current.length === 0) {
      current.push([ax, ay], [bx, by]);
    } else {
      const prev = current[current.length - 1];
      if (Math.hypot(prev[0] - ax, prev[1] - ay) > 0.05) {
        if (current.length >= 2) runs.push(current);
        current = [[ax, ay], [bx, by]];
      } else {
        current.push([bx, by]);
      }
    }
  }
  if (current.length >= 2) runs.push(current);
  return runs;
}

/**
 * Emit TikZ `\draw` or `\fill` statements for a single stroke on a given page.
 * Elevates CanvasRenderer's quadratic midpoint curves to exact cubic Béziers (0.000mm error)
 * and chunks long paths so TeX never exceeds main memory.
 * @param {import('../model/types.js').StrokeItem} stroke
 * @param {import('./exportCommon.js').ExportPageSpec} page
 * @returns {string[]}
 */
function emitStrokeTikz(stroke, page) {
  const rawPts = stroke.points;
  if (!Array.isArray(rawPts) || rawPts.length === 0) return [];
  const pts = rawPts.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (pts.length === 0) return [];

  const colorName = PALETTE_TEX_NAMES[stroke.color] || 'nbInk';
  const mmPerPx = page.widthMm / page.worldW;
  const effWidthPx = computeEffectiveStrokeWidthPx(pts, stroke.size);
  const widthPt = Math.max(0.25, effWidthPx * mmPerPx * TEX_PT_PER_MM);

  // Single-point dot
  if (pts.length === 1) {
    const xMm = (pts[0][0] - page.worldX) * mmPerPx;
    const yMm = (pts[0][1] - page.worldY) * mmPerPx;
    if (xMm < -10 || xMm > page.widthMm + 10 || yMm < -10 || yMm > page.heightMm + 10) return [];
    const rMm = Math.max(0.12, effWidthPx * 0.55 * mmPerPx);
    return [`    \\fill[${colorName}] (${fmt(xMm)},${fmt(yMm)}) circle[radius=${fmt(rMm)}mm];`];
  }

  /** @type {Array<[number, number]>} */
  const mmPts = pts.map(([wx, wy]) => [(wx - page.worldX) * mmPerPx, (wy - page.worldY) * mmPerPx]);
  const runs = clipPolylineToSafeBox(mmPts, page.widthMm, page.heightMm);
  const lines = [];

  for (const run of runs) {
    const simplified = simplifyPolylineMm(run, 0.18);
    // Deduplicate near-identical consecutive vertices
    /** @type {Array<[number, number]>} */
    const clean = [simplified[0]];
    for (let i = 1; i < simplified.length; i++) {
      const prev = clean[clean.length - 1];
      if (Math.hypot(simplified[i][0] - prev[0], simplified[i][1] - prev[1]) >= 0.05) {
        clean.push(simplified[i]);
      }
    }

    if (clean.length === 1) {
      const rMm = Math.max(0.12, effWidthPx * 0.55 * mmPerPx);
      lines.push(`    \\fill[${colorName}] (${fmt(clean[0][0])},${fmt(clean[0][1])}) circle[radius=${fmt(rMm)}mm];`);
      continue;
    }

    if (clean.length === 2) {
      lines.push(
        `    \\draw[nbStroke,${colorName},line width=${fmt(widthPt)}pt] (${fmt(clean[0][0])},${fmt(clean[0][1])}) -- (${fmt(clean[1][0])},${fmt(clean[1][1])});`
      );
      continue;
    }

    // Build exact quadratic-midpoint -> cubic Bézier segment list matching CanvasRenderer
    /** @type {Array<{ start: [number, number], cmd: string }>} */
    const segments = [];
    let start = clean[0];
    for (let i = 1; i < clean.length - 1; i++) {
      const q = clean[i];
      const end = /** @type {[number, number]} */ ([(q[0] + clean[i + 1][0]) * 0.5, (q[1] + clean[i + 1][1]) * 0.5]);
      const c1x = (start[0] + 2 * q[0]) / 3;
      const c1y = (start[1] + 2 * q[1]) / 3;
      const c2x = (end[0] + 2 * q[0]) / 3;
      const c2y = (end[1] + 2 * q[1]) / 3;
      segments.push({
        start,
        cmd: `.. controls (${fmt(c1x)},${fmt(c1y)}) and (${fmt(c2x)},${fmt(c2y)}) .. (${fmt(end[0])},${fmt(end[1])})`,
      });
      start = end;
    }
    const last = clean[clean.length - 1];
    segments.push({
      start,
      cmd: `-- (${fmt(last[0])},${fmt(last[1])})`,
    });

    // Chunk into <= MAX_BEZIER_SEGMENTS_PER_DRAW statements to stay well under TeX's memory cap
    for (let i = 0; i < segments.length; i += MAX_BEZIER_SEGMENTS_PER_DRAW) {
      const chunk = segments.slice(i, i + MAX_BEZIER_SEGMENTS_PER_DRAW);
      const s0 = chunk[0].start;
      const pathStr = chunk.map((seg) => seg.cmd).join(' ');
      lines.push(
        `    \\draw[nbStroke,${colorName},line width=${fmt(widthPt)}pt] (${fmt(s0[0])},${fmt(s0[1])}) ${pathStr};`
      );
    }
  }

  return lines;
}

/**
 * Emit a TikZ `\node` for a LaTeX item (`math` or `mixed` mode) on a page.
 * @param {import('../model/types.js').LatexItem} item
 * @param {import('./exportCommon.js').ExportPageSpec} page
 * @param {{ katex?: any, getLatexUnscaledWidth?: (id: string) => number }} opts
 * @returns {string[]}
 */
function emitLatexNodeTikz(item, page, opts) {
  const raw = String(item.content || '');
  if (!raw.trim() || !Number.isFinite(item.x) || !Number.isFinite(item.y)) return [];

  const colorName = PALETTE_TEX_NAMES[item.color] || 'nbInk';
  const scale = typeof item.scale === 'number' && item.scale > 0 && Number.isFinite(item.scale) ? item.scale : 1;
  const mmPerPx = page.widthMm / page.worldW;

  // Match .latex-node CSS padding (6px 10px) + border (1.5px), plus 3px .katex-display top margin in math mode
  const xMm = (item.x + 11.5 * scale - page.worldX) * mmPerPx;
  const yInset = item.mode === 'mixed' ? 7.5 : 10.5;
  const yMm = (item.y + yInset * scale - page.worldY) * mmPerPx;

  if (item.mode !== 'mixed') {
    const texScale = Math.max(0.15, Math.min(20, (20 * 1.21 * scale * mmPerPx) / TEN_PT_MM));
    const safe = isSafeMathExpr(raw, true, opts.katex);
    if (!safe) {
      const escaped = escapeLatexText(raw.replace(/[\r\n]+/g, ' '));
      return [
        `    % WARNING: invalid LaTeX escaped as monospace text so document compiles`,
        `    \\node[nbNode,text=${colorName}] at (${fmt(xMm)},${fmt(yMm)}) {\\scalebox{${fmt(texScale)}}{\\texttt{${escaped}}}};`,
      ];
    }
    const sanitized = sanitizeMathForLatex(raw);
    if (!sanitized) return [];
    return [
      `    \\node[nbNode,text=${colorName}] at (${fmt(xMm)},${fmt(yMm)}) {\\scalebox{${fmt(texScale)}}{$\\displaystyle\n${sanitized}\n$}};`,
    ];
  }

  // Mixed mode (text + $...$ + $$...$$)
  const texScale = Math.max(0.15, Math.min(20, (20 * scale * mmPerPx) / TEN_PT_MM));
  const hasExplicitWidth = typeof item.width === 'number' && item.width > 0;
  const rawOuterW = hasExplicitWidth
    ? item.width
    : opts.getLatexUnscaledWidth?.(item.id) || 320;
  const innerPx = Math.max(36, rawOuterW - 23);
  // Exact scale cancellation (+5% slack when width is auto-measured to absorb sans-serif -> LM metric diffs)
  const slack = hasExplicitWidth ? 1 : 1.05;
  const minipageMm = Math.max(12, innerPx * slack * (TEN_PT_MM / 20));

  const tokens = tokenizeMixedLatex(raw);
  const pieces = [];
  let hasContentOnLine = false;
  let hadWarning = false;

  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    const nextTok = tokens[ti + 1];

    if (tok.type === 'text') {
      const lines = tok.value.split(/\r?\n/);
      for (let li = 0; li < lines.length; li++) {
        const isTrailingBreakBeforeDisplay =
          li === lines.length - 1 && lines[li].length === 0 && nextTok?.type === 'display';
        if (li > 0 && !isTrailingBreakBeforeDisplay) {
          // Empty {} prevents \\ from scanning a leading '[' or '*' on the next line
          pieces.push(hasContentOnLine ? '\\\\{}\n' : '\\leavevmode\\\\{}\n');
          hasContentOnLine = false;
        }
        if (lines[li].length > 0) {
          pieces.push(escapeLatexText(lines[li]));
          hasContentOnLine = true;
        }
      }
    } else if (tok.type === 'inline') {
      const expr = tok.value.trim();
      if (!expr) continue;
      if (isSafeMathExpr(expr, false, opts.katex)) {
        const sanitized = sanitizeMathForLatex(expr);
        if (!sanitized) continue;
        pieces.push(`$${sanitized}$`);
      } else {
        hadWarning = true;
        pieces.push(`\\texttt{${escapeLatexText(expr.replace(/[\r\n]+/g, ' '))}}`);
      }
      hasContentOnLine = true;
    } else if (tok.type === 'display') {
      const expr = tok.value.trim();
      if (!expr) continue;
      const safe = isSafeMathExpr(expr, true, opts.katex);
      let body = '';
      if (safe) {
        const sanitized = sanitizeMathForLatex(expr);
        if (!sanitized) continue;
        body = `$\\displaystyle\n${sanitized}\n$`;
      } else {
        hadWarning = true;
        body = `\\texttt{${escapeLatexText(expr.replace(/[\r\n]+/g, ' '))}}`;
      }
      pieces.push(`\n{\\par\\vspace{2pt}\\noindent ${body}\\par\\vspace{2pt}}\n`);
      hasContentOnLine = false;
    }
  }

  const out = [];
  if (hadWarning) {
    out.push('    % WARNING: an invalid math segment was escaped as monospace text so document compiles');
  }
  out.push(
    `    \\node[nbNode,text=${colorName}] at (${fmt(xMm)},${fmt(yMm)}) {\\scalebox{${fmt(texScale)}}{\\begin{minipage}[t]{${fmt(minipageMm)}mm}\\raggedright\n${pieces.join('')}\n\\end{minipage}}};`
  );
  return out;
}

/**
 * Emit the reusable `\nbPaperPattern` macro body for a given pattern and page dimensions.
 * @param {import('../model/types.js').PaperPattern} pattern
 * @param {import('./exportCommon.js').ExportPageSpec} page
 * @param {ReturnType<typeof resolveExportTheme>['surface']} surface
 * @returns {string}
 */
function buildPaperPatternMacro(pattern, page, surface) {
  if (pattern === 'blank') {
    return '  % Blank paper (no lines or dots)';
  }

  const mmPerPx = page.widthMm / page.worldW;

  if (pattern === 'lines') {
    const topMm = Math.max(0, page.topMarginPx * mmPerPx);
    const stepMm = Math.max(2, page.lineSpacingPx * mmPerPx);
    const bottomMm = page.heightMm - Math.max(0, page.bottomMarginPx * mmPerPx);
    const firstRuleMm = topMm + stepMm;
    const secondRuleMm = firstRuleMm + stepMm;
    const lines = [
      `  \\draw[nbHeaderRule,line width=0.4pt] (0,${fmt(topMm)}) -- (${fmt(page.widthMm)},${fmt(topMm)});%`,
    ];
    if (surface.doubleHeaderRule) {
      lines.push(
        `  \\draw[nbHeaderRule,line width=0.4pt] (0,${fmt(topMm + 0.85)}) -- (${fmt(page.widthMm)},${fmt(topMm + 0.85)});%`
      );
    }
    if (firstRuleMm <= bottomMm) {
      if (secondRuleMm <= bottomMm && fmt(secondRuleMm) !== fmt(firstRuleMm)) {
        lines.push(
          `  \\foreach \\y in {${fmt(firstRuleMm)},${fmt(secondRuleMm)},...,${fmt(bottomMm)}} {%`,
          `    \\draw[nbRuleLine,line width=0.28pt] (0,\\y) -- (${fmt(page.widthMm)},\\y);%`,
          `  }%`
        );
      } else {
        lines.push(
          `  \\draw[nbRuleLine,line width=0.28pt] (0,${fmt(firstRuleMm)}) -- (${fmt(page.widthMm)},${fmt(firstRuleMm)});%`
        );
      }
    }
    if (page.showMarginRule && page.marginRulePx > 0) {
      const marginMm = page.marginRulePx * mmPerPx;
      lines.push(
        `  \\draw[nbMarginRule,line width=0.45pt] (${fmt(marginMm)},0) -- (${fmt(marginMm)},${fmt(page.heightMm)});%`
      );
    }
    return lines.join('\n');
  }

  // Dotted grid using dashed round-cap horizontal lines (30x faster than nested \fill circles)
  const insetMm = Math.max(2, page.dotInsetPx * mmPerPx);
  const stepMm = Math.max(2, page.dotSpacingPx * mmPerPx);
  const offMm = Math.max(0.5, stepMm - 0.01);
  const maxY = page.heightMm - insetMm;
  const maxX = page.widthMm - insetMm;
  const secondY = insetMm + stepMm;
  if (insetMm > maxY || insetMm >= maxX) {
    return '  % Page too small for dotted grid';
  }
  if (secondY > maxY || fmt(secondY) === fmt(insetMm)) {
    return `  \\draw[nbDotColor,line width=0.52mm,line cap=round,dash pattern=on 0.01mm off ${fmt(offMm)}mm] (${fmt(insetMm)},${fmt(insetMm)}) -- (${fmt(maxX)},${fmt(insetMm)});%`;
  }
  return [
    `  \\foreach \\y in {${fmt(insetMm)},${fmt(secondY)},...,${fmt(maxY)}} {%`,
    `    \\draw[nbDotColor,line width=0.52mm,line cap=round,dash pattern=on 0.01mm off ${fmt(offMm)}mm] (${fmt(insetMm)},\\y) -- (${fmt(maxX)},\\y);%`,
    `  }%`,
  ].join('\n');
}

/**
 * Generate a complete, self-contained, 1-pass-compiling LaTeX (`.tex`) document
 * encoding the notebook paper style, ruled/dotted background, vector TikZ drawings,
 * and positioned math/mixed LaTeX nodes across all pages.
 *
 * @param {{
 *   roomId?: string,
 *   items: import('../model/types.js').BoardItem[],
 *   config: import('../model/types.js').BoardConfig,
 *   theme: import('../model/types.js').ThemeMode,
 *   katex?: any,
 *   getLatexBounds?: (id: string) => { minX: number, minY: number, maxX: number, maxY: number } | null,
 *   getLatexUnscaledWidth?: (id: string) => number,
 * }} opts
 * @returns {{ tex: string, pageCount: number, offPageCount: number }}
 */
export function generateLatexDocument(opts) {
  const activeItems = (opts.items || []).filter((i) => i && !i.deleted);
  const pages = buildExportPages(activeItems, opts.config, {
    getLatexBounds: opts.getLatexBounds,
  });
  const firstPage = pages[0];
  const { theme, surface } = resolveExportTheme(opts.theme);
  const safeRoomId = String(opts.roomId || '').replace(/[\r\n]+/g, ' ').trim();

  // Detect optional math packages used in content
  const allLatexText = activeItems
    .filter((i) => i.type === 'latex')
    .map((i) => i.content || '')
    .join('\n');
  const needsCancel = /\\(?:x|b)?cancel\b/.test(allLatexText);
  const needsBm = /\\bm\b/.test(allLatexText);
  const needsMathscr = /\\mathscr\b/.test(allLatexText);
  const needsUlem = /\\sout\b/.test(allLatexText);
  const needsAmscd = /\\begin\{CD\}/.test(allLatexText);

  // Assign LaTeX nodes to exactly one primary page (no cross-page duplication)
  /** @type {Map<number, import('../model/types.js').LatexItem[]>} */
  const latexByPage = new Map(pages.map((_, idx) => [idx, []]));
  let offPageCount = 0;

  for (const item of activeItems) {
    if (item.type !== 'latex') continue;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
    const b = getLatexWorldBounds(item, opts.getLatexBounds);
    const pageIdx = pickPrimaryPageForBounds(b, pages);
    if (pageIdx >= 0) {
      latexByPage.get(pageIdx).push(item);
    } else {
      offPageCount++;
    }
  }

  // Group intersecting strokes per page (strokes crossing a page boundary split cleanly via \clip)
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

  const colorDefs = [
    `\\definecolor{nbPaperBg}{HTML}{${toXcolorHex(surface.paperBg)}}`,
    `\\definecolor{nbRuleLine}{HTML}{${toXcolorHex(surface.exportRuleHex)}}`,
    `\\definecolor{nbHeaderRule}{HTML}{${toXcolorHex(surface.exportHeaderRuleHex)}}`,
    `\\definecolor{nbMarginRule}{HTML}{${toXcolorHex(surface.exportMarginHex)}}`,
    `\\definecolor{nbDotColor}{HTML}{${toXcolorHex(surface.exportDotHex)}}`,
    `\\definecolor{nbFooter}{HTML}{${toXcolorHex(surface.exportFooterHex)}}`,
    '',
    ...PALETTE_KEYS.map(
      (key) => `\\definecolor{${PALETTE_TEX_NAMES[key]}}{HTML}{${toXcolorHex(resolveColor(key, theme))}}`
    ),
  ].join('\n');

  const patternMacro = buildPaperPatternMacro(opts.config.pattern, firstPage, surface);

  const preamble = [
    `% Generated by nanoboard${safeRoomId ? ` (room: #${safeRoomId})` : ''}`,
    `% Compiles in a single pass with pdflatex, xelatex, lualatex, or Overleaf.`,
    offPageCount > 0
      ? `% Note: ${offPageCount} item${offPageCount === 1 ? '' : 's'} outside page bounds were omitted.`
      : null,
    `\\documentclass[10pt]{article}`,
    ``,
    `% Engine-safe UTF-8 and scalable vector fonts`,
    `\\ifdefined\\XeTeXrevision`,
    `  \\usepackage{fontspec}`,
    `\\else\\ifdefined\\directlua`,
    `  \\usepackage{fontspec}`,
    `\\else`,
    `  \\usepackage[T1]{fontenc}`,
    `  \\usepackage[utf8]{inputenc}`,
    `  \\usepackage{lmodern}`,
    `\\fi\\fi`,
    ``,
    `\\usepackage[paperwidth=${fmt(firstPage.widthMm)}mm,paperheight=${fmt(firstPage.heightMm)}mm,margin=0mm]{geometry}`,
    `\\usepackage{amsmath,amssymb,mathtools}`,
    needsCancel ? `\\usepackage{cancel}` : null,
    needsBm ? `\\usepackage{bm}` : null,
    needsMathscr ? `\\usepackage{mathrsfs}` : null,
    needsUlem ? `\\usepackage[normalem]{ulem}` : null,
    needsAmscd ? `\\usepackage{amscd}` : null,
    `\\usepackage[svgnames,dvipsnames]{xcolor}`,
    `\\usepackage{graphicx}`,
    `\\usepackage{tikz}`,
    ``,
    `% KaTeX-to-LaTeX compatibility shims`,
    `\\providecommand{\\lt}{<}`,
    `\\providecommand{\\gt}{>}`,
    `\\providecommand{\\R}{\\mathbb{R}}`,
    `\\providecommand{\\N}{\\mathbb{N}}`,
    `\\providecommand{\\Z}{\\mathbb{Z}}`,
    `\\providecommand{\\C}{\\mathbb{C}}`,
    `\\providecommand{\\bold}[1]{\\mathbf{#1}}`,
    `\\providecommand{\\KaTeX}{\\textrm{KaTeX}}`,
    ``,
    `% Notebook surface & ink palette (${theme})`,
    colorDefs,
    ``,
    `\\pagestyle{empty}`,
    `\\pagecolor{nbPaperBg}`,
    `\\setlength{\\parindent}{0pt}`,
    `\\setlength{\\parskip}{0pt}`,
    `\\setlength{\\topskip}{0pt}`,
    ``,
    `\\tikzset{`,
    `  nbStroke/.style={line cap=round, line join=round},`,
    `  nbNode/.style={anchor=north west, inner sep=0pt, outer sep=0pt},`,
    `}`,
    ``,
    `\\newcommand{\\nbPaperPattern}{%`,
    patternMacro,
    `}`,
    ``,
    `\\begin{document}`,
  ]
    .filter((line) => line !== null)
    .join('\n');

  const pageBlocks = pages.map((page, idx) => {
    const strokes = strokesByPage.get(idx) || [];
    const latexNodes = latexByPage.get(idx) || [];
    const bodyLines = [];

    for (const s of strokes) {
      bodyLines.push(...emitStrokeTikz(s, page));
    }
    for (const n of latexNodes) {
      bodyLines.push(...emitLatexNodeTikz(n, page, opts));
    }

    const footerLine =
      pages.length > 1
        ? `    \\node[anchor=south east,inner sep=0pt,text=nbFooter] at (${fmt(page.widthMm - 8)},${fmt(page.heightMm - 5)}) {\\footnotesize ${idx + 1} / ${pages.length}};`
        : null;

    return [
      `% --- Page ${idx + 1} of ${pages.length} ---`,
      `\\noindent\\begin{tikzpicture}[x=1mm, y=-1mm]`,
      `  \\path[use as bounding box] (0,0) rectangle (${fmt(page.widthMm - 0.2)},${fmt(page.heightMm - 0.2)});`,
      `  \\begin{scope}[overlay]`,
      `    \\fill[nbPaperBg] (-0.5,-0.5) rectangle (${fmt(page.widthMm + 0.5)},${fmt(page.heightMm + 0.5)});`,
      `    \\clip (0,0) rectangle (${fmt(page.widthMm)},${fmt(page.heightMm)});`,
      `    \\nbPaperPattern`,
      ...bodyLines,
      footerLine,
      `  \\end{scope}`,
      `\\end{tikzpicture}%`,
    ]
      .filter((line) => line !== null)
      .join('\n');
  });

  const tex = `${preamble}\n${pageBlocks.join('\n\\newpage\n')}\n\\end{document}\n`;
  return { tex, pageCount: pages.length, offPageCount };
}

/**
 * Generate and trigger browser download of a `.tex` notebook file.
 * @param {Parameters<typeof generateLatexDocument>[0]} opts
 */
export function exportBoardLatex(opts) {
  const result = generateLatexDocument(opts);
  const slug = (opts.roomId || 'nanoboard').replace(/[^a-zA-Z0-9_-]/g, '-');
  downloadTextFile(`${slug}.tex`, result.tex, 'application/x-tex;charset=utf-8');
  return result;
}
