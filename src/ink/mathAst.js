/**
 * Valid-by-construction KaTeX sanitizer & syntax-aware beam scorer.
 *
 * Raw CTC predictions mid-equation can temporarily have unbalanced braces
 * (e.g., `\prod_{\sigma\in G_F}}` or `\frac{a+b` while you're still drawing
 * the denominator). This module repairs them deterministically so KaTeX always
 * renders a clean live preview (with `\square` placeholders for open slots).
 */

const TOKEN_RE = /\\(?:begin|end)\{[a-zA-Z*]+\}|\\([a-zA-Z]+|[^a-zA-Z\s])|(\S)/g;

const MATRIX_PAIRS = new Map([['(', ')'], ['[', ']'], ['\\{', '\\}'], ['|', '|']]);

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

  // MathWriting uses plain delimiters. Scale only pairs enclosing a whole matrix.
  if (out.includes('\\begin{matrix}')) {
    const starts = [];
    for (let i = 0; i < out.length; i++) {
      if (out[i] === '\\begin{matrix}') starts.push(i - 1);
      if (out[i] !== '\\end{matrix}') continue;
      const start = starts.pop();
      const close = MATRIX_PAIRS.get(out[start]);
      if (close && close === out[i + 1] && out[start - 1] !== '\\left') {
        out[start] = '\\left' + out[start];
        out[i + 1] = '\\right' + close;
      }
    }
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
  '\\not',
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
    } else if (tok === '&') {
      if (matrixDepth <= 0) penalty -= 5.0; // misplaced `&` outside matrix environment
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
 * Filter recognition alternatives to only candidates whose display and commit strings
 * pass validation (e.g. real KaTeX parsing), preserving rank order.
 * @template {{ display: string, commit: string }} T
 * @param {T[]} alternatives
 * @param {(latex: string) => boolean} isValid
 * @returns {T[]}
 */
export function filterValidAlternatives(alternatives, isValid) {
  if (!Array.isArray(alternatives) || alternatives.length === 0) return [];
  return alternatives.filter((a) => validPair(a, isValid));
}

function validPair(a, check) {
  return a?.display && a.commit && check(a.display) && (a.display === a.commit || check(a.commit));
}

/**
 * Validate and adapt raw worker alternatives for either standalone drawing or right-edge
 * continuation (`appendPrefix`), guaranteeing both chunk chips and full expressions parse cleanly.
 *
 * @param {{
 *   alternatives: Array<{ raw: string, display: string, commit: string, logProb?: number }>,
 *   appendPrefix?: string | null,
 *   isValid: (latex: string) => boolean,
 * }} params
 * @returns {{
 *   chunkDisplay: string,
 *   displayLatex: string,
 *   commitLatex: string,
 *   alternatives: Array<{ raw: string, chipDisplay: string, display: string, commit: string, logProb?: number }>,
 * }}
 */
export function adaptRecognitionAlternatives({ alternatives, appendPrefix = null, isValid }) {
  const checked = new Map();
  const check = (s) => {
    if (!checked.has(s)) checked.set(s, isValid(s));
    return checked.get(s);
  };
  const adapted = [];
  for (const a of alternatives || []) {
    if (!validPair(a, check)) continue;
    const next = { ...a, chipDisplay: a.display };
    if (appendPrefix) {
      next.display = joinContinuationLatex(appendPrefix, a.display);
      next.commit = joinContinuationLatex(appendPrefix, a.commit);
      if (!validPair(next, check)) continue;
    }
    adapted.push(next);
    if (adapted.length === 3) break;
  }

  const top = adapted[0] || null;
  return {
    chunkDisplay: top ? top.chipDisplay : '',
    displayLatex: top ? top.display : '',
    commitLatex: top ? top.commit : '',
    alternatives: adapted,
  };
}

/**
 * Join a locked prefix LaTeX expression with newly recognized continuation LaTeX.
 * Keeps spacing safe around alpha commands (e.g. `\alpha` + `x` -> `\alpha x`).
 * @param {string} prefixLatex
 * @param {string} suffixLatex
 * @returns {string}
 */
export function joinContinuationLatex(prefixLatex, suffixLatex) {
  return joinSpliceLatex(prefixLatex, suffixLatex, '');
}

function _joinTwoLatex(left, right) {
  const l = (left || '').trimEnd();
  const r = (right || '').trimStart();
  if (!l) return r;
  if (!r) return l;
  // Always separate if left ends with an alpha command (`\alpha`, `\sin`) and right starts with a letter,
  // or between standalone tokens for clean readability.
  const needsSpace = /\\[a-zA-Z]+$/.test(l) && /^[a-zA-Z]/.test(r);
  const attachTight = r.startsWith('^') || r.startsWith('_') || l.endsWith('^') || l.endsWith('_') || l.endsWith('{') || r.startsWith('}');
  if (attachTight && !needsSpace) return `${l}${r}`;
  return `${l} ${r}`;
}

/**
 * Losslessly splice `middle` between `prefix` and `suffix` with safe LaTeX command spacing.
 * @param {string} prefix
 * @param {string} middle
 * @param {string} suffix
 * @returns {string}
 */
export function joinSpliceLatex(prefix, middle, suffix) {
  const left = _joinTwoLatex(prefix, middle);
  return _joinTwoLatex(left, suffix).trim();
}

const BINARY_ARG_COMMANDS = new Set(['\\frac', '\\dfrac', '\\tfrac', '\\binom', '\\overset', '\\underset']);

const EXTRA_UNARY_COMMANDS = new Set([
  '\\text',
  '\\operatorname',
  '\\mathcal',
  '\\mathfrak',
  '\\mathscr',
  '\\mathsf',
  '\\mathtt',
  '\\ddot',
  '\\widehat',
  '\\widetilde',
  '\\overbrace',
  '\\underbrace',
  '\\boxed',
  '\\cancel',
  '\\phantom',
]);

function _skipWs(s, pos) {
  while (pos < s.length && /\s/.test(s[pos])) pos++;
  return pos;
}

function _readBalancedGroup(s, pos, openCh, closeCh) {
  if (pos >= s.length || s[pos] !== openCh) return pos;
  let depth = 0;
  let i = pos;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (s[i] === openCh) depth++;
    else if (s[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return s.length;
}

function _readLatexArg(s, pos) {
  const i = _skipWs(s, pos);
  if (i >= s.length) return i;
  if (s[i] === '{') return _readBalancedGroup(s, i, '{', '}');
  if (s[i] === '\\') {
    let j = i + 1;
    if (j < s.length && /[a-zA-Z]/.test(s[j])) {
      while (j < s.length && /[a-zA-Z]/.test(s[j])) j++;
      return j;
    }
    return Math.min(s.length, j + 1);
  }
  return i + 1;
}

/**
 * Split a LaTeX expression into top-level balanced visual tokens with exact source slices.
 * Keeps compounds intact (`\frac{a}{b}`, `\sqrt[3]{x}`, `\dot{x}`, `\begin{...}...\end{...}`)
 * and attaches immediately trailing `^{...}` / `_{...}` scripts to their base atom.
 *
 * @param {string} latex
 * @returns {Array<{ text: string, start: number, end: number }>}
 */
export function tokenizeLatexTopLevel(latex) {
  const s = latex || '';
  const tokens = [];
  let i = 0;

  while (i < s.length) {
    i = _skipWs(s, i);
    if (i >= s.length) break;
    const start = i;
    let end = i;

    if (s.startsWith('\\begin{', i)) {
      const envEnd = s.indexOf('}', i + 7);
      if (envEnd !== -1) {
        const envName = s.slice(i + 7, envEnd);
        const closeTag = `\\end{${envName}}`;
        const openTag = `\\begin{${envName}}`;
        let depth = 1;
        let scan = envEnd + 1;
        while (scan < s.length && depth > 0) {
          const nextOpen = s.indexOf(openTag, scan);
          const nextClose = s.indexOf(closeTag, scan);
          if (nextClose === -1) {
            scan = s.length;
            break;
          }
          if (nextOpen !== -1 && nextOpen < nextClose) {
            depth++;
            scan = nextOpen + openTag.length;
          } else {
            depth--;
            scan = nextClose + closeTag.length;
          }
        }
        end = scan;
      } else {
        end = i + 1;
      }
    } else if (s[i] === '\\') {
      let cmdEnd = i + 1;
      if (cmdEnd < s.length && /[a-zA-Z]/.test(s[cmdEnd])) {
        while (cmdEnd < s.length && /[a-zA-Z]/.test(s[cmdEnd])) cmdEnd++;
      } else if (cmdEnd < s.length) {
        cmdEnd++;
      }
      const cmd = s.slice(i, cmdEnd);
      end = cmdEnd;

      if (cmd === '\\left') {
        // Keep balanced `\left<delim>...\right<delim>` intact so deleting/replacing never leaves unmatched `\right`
        let scan = _readLatexArg(s, end);
        let depth = 1;
        while (scan < s.length && depth > 0) {
          if (s.startsWith('\\left', scan) && !/[a-zA-Z]/.test(s[scan + 5] || '')) {
            depth++;
            scan = _readLatexArg(s, scan + 5);
          } else if (s.startsWith('\\right', scan) && !/[a-zA-Z]/.test(s[scan + 6] || '')) {
            depth--;
            scan = _readLatexArg(s, scan + 6);
          } else {
            scan++;
          }
        }
        end = scan;
      } else if (cmd === '\\right') {
        end = _readLatexArg(s, end);
      } else if (BINARY_ARG_COMMANDS.has(cmd)) {
        end = _readLatexArg(s, end);
        end = _readLatexArg(s, end);
      } else if (UNARY_ARG_COMMANDS.has(cmd) || EXTRA_UNARY_COMMANDS.has(cmd)) {
        const afterWs = _skipWs(s, end);
        if (cmd === '\\sqrt' && s[afterWs] === '[') {
          end = _readBalancedGroup(s, afterWs, '[', ']');
        }
        end = _readLatexArg(s, end);
      }
    } else if (s[i] === '{') {
      end = _readBalancedGroup(s, i, '{', '}');
    } else {
      end = i + 1;
    }

    // Attach trailing scripts (`^...` / `_...`) cleanly to this base atom (e.g. `\int_0^1`, `x^2`)
    while (end < s.length) {
      const next = _skipWs(s, end);
      if (next < s.length && (s[next] === '^' || s[next] === '_')) {
        end = _readLatexArg(s, next + 1);
      } else {
        break;
      }
    }

    const text = s.slice(start, end).trim();
    if (text) {
      tokens.push({ text, start, end });
    }
    i = Math.max(end, start + 1);
  }

  return tokens;
}

const CHUNK_SPLIT_OPS = new Set([
  '+',
  '-',
  '=',
  '<',
  '>',
  ',',
  '\\pm',
  '\\mp',
  '\\equiv',
  '\\approx',
  '\\sim',
  '\\le',
  '\\ge',
  '\\leq',
  '\\geq',
  '\\neq',
  '\\ne',
  '\\to',
  '\\rightarrow',
  '\\mapsto',
  '\\implies',
  '\\iff',
]);

const CHUNK_FALLBACK_OPS = new Set(['\\cdot', '\\times']);

/**
 * Group top-level LaTeX tokens into readable semantic math chunks (terms split at top-level
 * additive/relation operators, keeping each leading operator attached to its following term
 * and keeping balanced `(...)`/`[...]` groups intact).
 *
 * Fallback: if a single giant chunk has > 10 tokens with no additive/relation split, split at
 * top-level `\cdot`/`\times` so long products stay manageable.
 *
 * @param {string} latex
 * @returns {Array<{ text: string, start: number, end: number }>}
 */
export function chunkLatexTerms(latex) {
  const s = latex || '';
  const tokens = tokenizeLatexTopLevel(s);
  if (tokens.length <= 1) return tokens;

  const chunks = [];
  let parenDepth = 0;
  let chunkStartIdx = 0;

  const flushChunk = (fromIdx, toIdx) => {
    if (fromIdx > toIdx) return;
    const count = toIdx - fromIdx + 1;
    // Fallback split only for extra-long single chunks (> 10 atoms) at top-level \cdot/\times
    if (count > 10) {
      let subStart = fromIdx;
      let subDepth = 0;
      const subChunks = [];
      for (let k = fromIdx; k <= toIdx; k++) {
        const t = tokens[k].text;
        if (k > subStart && subDepth === 0 && CHUNK_FALLBACK_OPS.has(t)) {
          subChunks.push([subStart, k - 1]);
          subStart = k;
        }
        if (t === '(' || t === '[') subDepth++;
        else if ((t === ')' || t === ']') && subDepth > 0) subDepth--;
      }
      subChunks.push([subStart, toIdx]);
      if (subChunks.length > 1) {
        for (const [a, b] of subChunks) {
          const start = tokens[a].start;
          const end = tokens[b].end;
          const text = s.slice(start, end).trim();
          if (text) chunks.push({ text, start, end });
        }
        return;
      }
    }

    const start = tokens[fromIdx].start;
    const end = tokens[toIdx].end;
    const text = s.slice(start, end).trim();
    if (text) chunks.push({ text, start, end });
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text;
    const isSplit = i > chunkStartIdx && parenDepth === 0 && CHUNK_SPLIT_OPS.has(t);
    // Avoid creating a degenerate standalone operator chunk if previous token was also a split op
    const prevWasSplit = i > 0 && CHUNK_SPLIT_OPS.has(tokens[i - 1].text);
    if (isSplit && !prevWasSplit) {
      flushChunk(chunkStartIdx, i - 1);
      chunkStartIdx = i;
    }

    if (t === '(' || t === '[') parenDepth++;
    else if ((t === ')' || t === ']') && parenDepth > 0) parenDepth--;
  }

  flushChunk(chunkStartIdx, tokens.length - 1);
  return chunks;
}

/**
 * Return only the immediately neighboring chunk(s) around an active splice slot so the
 * 44px preview bar stays calm and readable even on long equations.
 *
 * @param {string} prefix
 * @param {string} suffix
 * @returns {{ prevSnippet: string, prevClipped: boolean, nextSnippet: string, nextClipped: boolean }}
 */
export function extractNeighborContext(prefix, suffix) {
  const preChunks = chunkLatexTerms(prefix || '');
  const sufChunks = chunkLatexTerms(suffix || '');
  return {
    prevSnippet: preChunks.length > 0 ? preChunks[preChunks.length - 1].text : '',
    prevClipped: preChunks.length > 1,
    nextSnippet: sufChunks.length > 0 ? sufChunks[0].text : '',
    nextClipped: sufChunks.length > 1,
  };
}
