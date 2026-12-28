/**
 * Valid-by-construction KaTeX sanitizer & syntax-aware beam scorer.
 *
 * Raw CTC predictions mid-equation can temporarily have unbalanced braces
 * (e.g., `\prod_{\sigma\in G_F}}` or `\frac{a+b` while you're still drawing
 * the denominator). This module repairs them deterministically so KaTeX always
 * renders a clean live preview (with `\square` placeholders for open slots).
 */

export { shouldAutoCommitNewStroke, detectScribbleErase } from './geometry.js?v=7';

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
 * Join a locked prefix LaTeX expression with newly recognized continuation LaTeX.
 * Keeps spacing safe around alpha commands (e.g. `\alpha` + `x` -> `\alpha x`).
 * @param {string} prefixLatex
 * @param {string} suffixLatex
 * @returns {string}
 */
export function joinContinuationLatex(prefixLatex, suffixLatex) {
  const pre = (prefixLatex || '').trim();
  const suf = (suffixLatex || '').trim();
  if (!pre) return suf;
  if (!suf) return pre;
  return `${pre} ${suf}`;
}
