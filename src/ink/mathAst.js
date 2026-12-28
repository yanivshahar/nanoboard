/**
 * Valid-by-construction KaTeX sanitizer & scribble-through gesture detector.
 *
 * Raw CTC predictions mid-equation can temporarily have unbalanced braces
 * (e.g., `\prod_{\sigma\in G_F}}` or `\frac{a+b` while you're still drawing
 * the denominator). This module repairs them deterministically so KaTeX always
 * renders a clean live preview (with `\square` placeholders for open slots).
 */

const TOKEN_RE = /\\(?:begin|end)\{[a-zA-Z*]+\}|\\([a-zA-Z]+|[^a-zA-Z\s])|(\S)/g;

/** Known upright math function words that MathWriting's normalizedLabel spells without `\`. */
const KNOWN_OPERATORS = [
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'log',
  'ln',
  'exp',
  'lim',
  'max',
  'min',
  'sup',
  'inf',
  'det',
  'gcd',
  'mod',
];

const OP_REGEX = new RegExp(`(^|[^a-zA-Z\\\\])(${KNOWN_OPERATORS.join('|')})(?![a-zA-Z])`, 'g');

/**
 * Lightly prettify standalone MathWriting plain-text operators (`sin`, `log`, `lim`)
 * into upright LaTeX commands (`\sin`, `\log`, `\lim`) for crisp KaTeX rendering.
 * @param {string} latex
 * @returns {string}
 */
export function prettifyMathOperators(latex) {
  if (!latex) return '';
  return latex.replace(OP_REGEX, (match, prefix, op) => {
    if (op === 'mod') return `${prefix}\\bmod `;
    return `${prefix}\\${op} `;
  });
}

/**
 * Repair unbalanced braces, incomplete `\frac`/`\sqrt`/`^`/`_`, and unclosed matrix envs
 * so KaTeX always renders cleanly during live streaming handwriting.
 *
 * @param {string} rawLatex
 * @param {{ showSlots?: boolean, prettifyOps?: boolean }} [opts]
 * @returns {string}
 */
export function sanitizeLiveLatex(rawLatex, opts = {}) {
  const showSlots = opts.showSlots !== false;
  const slot = showSlots ? '\\square' : '';
  const trimmed = (rawLatex || '').trim();
  if (!trimmed) return '';

  const tokens = trimmed.match(TOKEN_RE) || [];
  const out = [];
  let braceDepth = 0;
  let matrixDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '{') {
      braceDepth++;
      out.push(tok);
    } else if (tok === '}') {
      if (braceDepth > 0) {
        braceDepth--;
        out.push(tok);
      }
      // Drop stray excess `}` (e.g. `G_F}}`) instead of crashing KaTeX!
    } else if (tok === '\\begin{matrix}') {
      matrixDepth++;
      out.push(tok);
    } else if (tok === '\\end{matrix}') {
      if (matrixDepth > 0) {
        matrixDepth--;
        out.push(tok);
      }
    } else {
      out.push(tok);
    }
  }

  // Close any unclosed `{` groups cleanly
  while (braceDepth > 0) {
    if (out.length > 0 && out[out.length - 1] === '{') {
      if (slot) out.push(slot);
    }
    out.push('}');
    braceDepth--;
  }

  // Close any unclosed `\begin{matrix}`
  while (matrixDepth > 0) {
    out.push('\\end{matrix}');
    matrixDepth--;
  }

  // Join tokens with safe spacing between alpha commands and alphanumeric tokens
  const joined = [];
  for (let i = 0; i < out.length; i++) {
    const tok = out[i];
    if (joined.length > 0) {
      const prev = joined[joined.length - 1];
      const prevIsAlphaCmd =
        prev.startsWith('\\') && prev.length > 1 && /^[a-zA-Z]+$/.test(prev.slice(1));
      const currStartsAlnum = /^[a-zA-Z0-9]/.test(tok[0]);
      if (prevIsAlphaCmd && currStartsAlnum) {
        joined.push(' ');
      }
    }
    joined.push(tok);
  }

  let s = joined.join('');

  // Fill dangling operators at end of stream (including nested braces like `\frac{a^{2}}`)
  // so KaTeX never throws on incomplete fractions, roots, or scripts mid-equation.
  s = _fillDanglingFrac(s, slot);
  s = s.replace(/\\sqrt\s*$/, `\\sqrt{${slot}}`);
  s = s.replace(/(\^|_)\s*$/, `$1{${slot}}`);
  // Fix accidental double script like `x^_` or `x_^`
  s = s.replace(/\^\s*_/g, '_').replace(/_\s*\^/g, '^');

  if (opts.prettifyOps) {
    s = prettifyMathOperators(s);
  }
  return s.trim();
}

/**
 * Append `{slot}` when a string ends with bare `\frac` or `\frac{<balanced-numerator>}`
 * (handles arbitrary nested braces like `\frac{a^{2}}`).
 * @param {string} s
 * @param {string} slot
 * @returns {string}
 */
function _fillDanglingFrac(s, slot) {
  if (/\\frac\s*$/.test(s)) {
    return s.replace(/\\frac\s*$/, `\\frac{${slot}}{${slot}}`);
  }
  // Scan backward if string ends with `}` to see whether it closes a `\frac{...}` numerator
  const trimmed = s.trimEnd();
  if (!trimmed.endsWith('}')) return s;
  let depth = 0;
  let openIdx = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === '}') depth++;
    else if (ch === '{') {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx >= 5 && trimmed.slice(0, openIdx).trimEnd().endsWith('\\frac')) {
    return `${trimmed}{${slot}}`;
  }
  return s;
}

const UNARY_ARG_COMMANDS = new Set([
  '\\overline',
  '\\underline',
  '\\hat',
  '\\bar',
  '\\vec',
  '\\dot',
  '\\tilde',
  '\\mathbb',
  '\\mathrm',
  '\\mathbf',
  '\\boldsymbol',
  '\\sqrt',
]);

/**
 * Score a raw CTC LaTeX beam for KaTeX structural validity (0 = clean, negative = broken).
 * Demotes syntactically invalid beams like `\overline_{1}` or `{_{1}}` so valid runner-up
 * beams like `X_{1}` automatically win rank #1.
 *
 * @param {string} rawLatex
 * @returns {number}
 */
export function scoreLatexSyntax(rawLatex) {
  const trimmed = (rawLatex || '').trim();
  if (!trimmed) return -10;
  const tokens = trimmed.match(TOKEN_RE) || [];
  let penalty = 0;
  let braceDepth = 0;
  let matrixDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;
    const prev = i > 0 ? tokens[i - 1] : null;

    if (tok === '{') {
      braceDepth++;
      if (next === '^' || next === '_') penalty -= 5.0; // invalid `{_{1}}` with no base
    } else if (tok === '}') {
      if (braceDepth <= 0) penalty -= 3.5; // stray excess `}`
      else braceDepth--;
    } else if (tok === '\\begin{matrix}') {
      matrixDepth++;
    } else if (tok === '\\end{matrix}') {
      if (matrixDepth <= 0) penalty -= 4.0;
      else matrixDepth--;
    } else if (tok === '^' || tok === '_') {
      if (prev === null || prev === '^' || prev === '_') penalty -= 5.0;
      if (next === null || next === '^' || next === '_' || next === '}') penalty -= 4.0;
    } else if (UNARY_ARG_COMMANDS.has(tok)) {
      // Unary accent/style commands MUST be followed by `{...}` or a valid operand, never `^`/`_`/`}`
      if (next === null || next === '^' || next === '_' || next === '}') {
        penalty -= 6.0;
      }
    } else if (tok === '\\frac') {
      if (next === null || next === '^' || next === '_' || next === '}') {
        penalty -= 5.0;
      }
    }
  }

  // Minor penalty for unclosed `{` (common mid-stroke while still drawing)
  if (braceDepth > 0) penalty -= 0.6 * braceDepth;
  if (matrixDepth > 0) penalty -= 1.0 * matrixDepth;
  return penalty;
}

/**
 * Determine whether a new stroke starting at `[wx, wy]` lands clearly outside the
 * current equation lane (e.g., starting a new line below or jumping to a distant spot),
 * signaling that the current equation should auto-commit onto the board.
 *
 * Carefully avoids false triggers on `\int_a^b` limits, `\frac` denominators, and exponents.
 *
 * @param {[number, number]} startPt
 * @param {Array<Array<[number, number]>>} existingStrokes
 * @param {number} [viewportScale=1]
 * @returns {boolean}
 */
export function shouldAutoCommitNewStroke(startPt, existingStrokes, viewportScale = 1) {
  if (!startPt || !existingStrokes || existingStrokes.length === 0) return false;
  const scale = Math.max(0.15, viewportScale || 1);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const tallHeights = [];

  for (let i = 0; i < existingStrokes.length; i++) {
    const s = existingStrokes[i];
    if (!s || s.length === 0) continue;
    const b = strokeBounds(s);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    if (b.h > 0 && b.h >= 0.25 * b.w) {
      tallHeights.push(b.h);
    }
  }

  if (!Number.isFinite(minX)) return false;

  let charH;
  if (tallHeights.length >= 2) {
    tallHeights.sort((a, b) => a - b);
    const mid = tallHeights.length >> 1;
    charH = tallHeights.length % 2 === 1 ? tallHeights[mid] : 0.5 * (tallHeights[mid - 1] + tallHeights[mid]);
  } else {
    charH = Math.max(maxY - minY, 28 / scale);
  }
  // Clamp charH to reasonable screen-relative bounds so a tiny dot or huge integral stays sane
  charH = Math.max(24 / scale, Math.min(110 / scale, charH));

  const [wx, wy] = startPt;
  if (wy > maxY + 1.6 * charH) return true; // clearly a new line below
  if (wy < minY - 1.8 * charH) return true; // clearly a new line above
  if (wx > maxX + 3.8 * charH) return true; // far to the right
  if (wx < minX - 2.5 * charH) return true; // far to the left
  return false;
}

/**
 * Compute bounding box of a raw stroke `Array<[x, y]>`.
 * @param {Array<[number, number]>} pts
 */
function strokeBounds(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0];
    const y = pts[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/**
 * Heuristic scribble-through erase detector (scale-invariant across zoom levels):
 * Detects a fast back-and-forth scratch-out stroke (>= 3 sharp horizontal X reversals
 * and total path length >= 2.6x its bounding width) overlapping one or more existing strokes.
 *
 * Returns indices of overlapped strokes to erase, or `null` if this is a normal math stroke.
 *
 * @param {Array<[number, number]>} candidate
 * @param {Array<Array<[number, number]>>} existingStrokes
 * @param {number} [viewportScale=1]
 * @returns {number[] | null}
 */
export function detectScribbleErase(candidate, existingStrokes, viewportScale = 1) {
  if (!candidate || candidate.length < 10 || existingStrokes.length === 0) return null;

  const cb = strokeBounds(candidate);
  const scale = Math.max(0.15, viewportScale || 1);
  // Require at least ~18 screen pixels wide (so zoomed-in 300% small strokes still erase cleanly)
  const minWidthWorld = 18 / scale;
  if (cb.w < minWidthWorld) return null;

  let pathLen = 0;
  let reversals = 0;
  let lastDir = 0;
  const minStepX = Math.max(4 / scale, cb.w * 0.12);
  let accumDx = 0;

  for (let i = 1; i < candidate.length; i++) {
    const dx = candidate[i][0] - candidate[i - 1][0];
    const dy = candidate[i][1] - candidate[i - 1][1];
    pathLen += Math.hypot(dx, dy);
    accumDx += dx;
    if (Math.abs(accumDx) >= minStepX) {
      const dir = accumDx > 0 ? 1 : -1;
      if (lastDir !== 0 && dir !== lastDir) {
        reversals++;
      }
      lastDir = dir;
      accumDx = 0;
    }
  }

  // Must zig-zag horizontally at least 3 times and travel >= 2.6x its width
  if (reversals < 3 || pathLen < cb.w * 2.6) return null;

  const tinyThreshold = 12 / scale;
  const hitIndices = [];
  for (let i = 0; i < existingStrokes.length; i++) {
    const eb = strokeBounds(existingStrokes[i]);
    const overlapX = Math.max(0, Math.min(cb.maxX, eb.maxX) - Math.max(cb.minX, eb.minX));
    const overlapY = Math.max(0, Math.min(cb.maxY, eb.maxY) - Math.max(cb.minY, eb.minY));
    const ew = Math.max(1e-3, eb.w);
    const eh = Math.max(1e-3, eb.h);
    if (
      (overlapX * overlapY) / (ew * eh) >= 0.25 ||
      (overlapX > 0 && overlapY > 0 && eb.w < tinyThreshold && eb.h < tinyThreshold)
    ) {
      hitIndices.push(i);
    }
  }

  return hitIndices.length > 0 ? hitIndices : null;
}
