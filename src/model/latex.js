/**
 * Safe LaTeX & mixed text+math rendering helpers built around KaTeX.
 * Plain text is always HTML-escaped and KaTeX runs with `trust: false` to prevent XSS.
 */

/**
 * Escape HTML special characters.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Check whether a math LaTeX string parses cleanly in KaTeX without error.
 * Returns `true` while KaTeX is still loading so offline/slow connections stay usable.
 * @param {{ renderToString: Function } | null} katex
 * @param {string} content
 * @returns {boolean}
 */
export function isValidKatex(katex, content) {
  const source = String(content ?? '').trim();
  if (!source) return false;
  if (!katex || typeof katex.renderToString !== 'function') return true;
  try {
    katex.renderToString(source, {
      displayMode: true,
      throwOnError: true,
      strict: false,
      trust: false,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Tokenize mixed text+math content into ordered text, inline-math ($...$), and display-math ($$...$$) segments.
 * Handles escaped `\$` as a literal `$` inside text segments. Shared by KaTeX rendering and `.tex` export.
 * @param {string} content
 * @returns {Array<{ type: 'text' | 'inline' | 'display', value: string }>}
 */
export function tokenizeMixedLatex(content) {
  const source = String(content ?? '');
  /** @type {Array<{ type: 'text' | 'inline' | 'display', value: string }>} */
  const tokens = [];
  let i = 0;
  const len = source.length;
  let textBuf = '';

  const flushText = () => {
    if (!textBuf) return;
    tokens.push({ type: 'text', value: textBuf });
    textBuf = '';
  };

  while (i < len) {
    if (source[i] === '\\' && source[i + 1] === '$') {
      textBuf += '$';
      i += 2;
      continue;
    }

    if (source[i] === '$' && source[i + 1] === '$') {
      let closeIdx = -1;
      for (let j = i + 2; j < len - 1; j++) {
        if (source[j] === '\\') {
          j++;
          continue;
        }
        if (source[j] === '$' && source[j + 1] === '$') {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        flushText();
        tokens.push({ type: 'display', value: source.slice(i + 2, closeIdx) });
        i = closeIdx + 2;
        continue;
      }
      // Unclosed $$ stays literal text rather than falling through to single-$ pairing
      textBuf += '$$';
      i += 2;
      continue;
    }

    if (source[i] === '$') {
      let closeIdx = -1;
      for (let j = i + 1; j < len; j++) {
        if (source[j] === '\\') {
          j++;
          continue;
        }
        if (source[j] === '$') {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1 && closeIdx > i + 1) {
        flushText();
        tokens.push({ type: 'inline', value: source.slice(i + 1, closeIdx) });
        i = closeIdx + 1;
        continue;
      }
    }

    textBuf += source[i];
    i++;
  }

  flushText();
  return tokens;
}

/**
 * Render LaTeX content in either pure 'math' mode or 'mixed' text + $...$ / $$...$$ mode.
 * @param {{ renderToString: Function } | null} katex
 * @param {string} content
 * @param {import('./types.js').LatexMode} [mode='math']
 * @returns {{ html: string, error: string | null }}
 */
export function renderLatexContent(katex, content, mode = 'math') {
  const source = String(content ?? '');
  if (!source.trim()) {
    return { html: '', error: null };
  }
  if (!katex || typeof katex.renderToString !== 'function') {
    return {
      html: `<code>${escapeHtml(source)}</code>`,
      error: 'KaTeX is still loading or offline',
    };
  }

  if (mode === 'math') {
    try {
      const html = katex.renderToString(source, {
        displayMode: true,
        throwOnError: true,
        strict: false,
        trust: false,
      });
      return { html, error: null };
    } catch (err) {
      const html = katex.renderToString(source, {
        displayMode: true,
        throwOnError: false,
        strict: false,
        trust: false,
      });
      return { html, error: err?.message || 'Invalid LaTeX syntax' };
    }
  }

  const tokens = tokenizeMixedLatex(source);
  const parts = [];
  let firstError = null;

  for (const tok of tokens) {
    if (tok.type === 'text') {
      parts.push(escapeHtml(tok.value).replace(/\r?\n/g, '<br>'));
    } else {
      parts.push(
        renderSegment(katex, tok.value, tok.type === 'display', (msg) => {
          if (!firstError) firstError = msg;
        })
      );
    }
  }

  return { html: parts.join(''), error: firstError };
}

/**
 * @param {{ renderToString: Function }} katex
 * @param {string} expr
 * @param {boolean} displayMode
 * @param {(msg: string) => void} onError
 */
function renderSegment(katex, expr, displayMode, onError) {
  try {
    return katex.renderToString(expr, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
    });
  } catch (err) {
    onError(err?.message || 'Invalid LaTeX syntax');
    return katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  }
}
