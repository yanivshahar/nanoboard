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

  // Mixed mode: tokenize $$...$$, $...$, escaped \$, and plain text.
  const parts = [];
  let firstError = null;
  let i = 0;
  const len = source.length;
  let textBuf = '';

  const flushText = () => {
    if (!textBuf) return;
    parts.push(escapeHtml(textBuf).replace(/\r?\n/g, '<br>'));
    textBuf = '';
  };

  while (i < len) {
    if (source[i] === '\\' && source[i + 1] === '$') {
      textBuf += '$';
      i += 2;
      continue;
    }

    if (source[i] === '$' && source[i + 1] === '$') {
      const closeIdx = source.indexOf('$$', i + 2);
      if (closeIdx !== -1) {
        flushText();
        const expr = source.slice(i + 2, closeIdx);
        parts.push(
          renderSegment(katex, expr, true, (msg) => {
            if (!firstError) firstError = msg;
          })
        );
        i = closeIdx + 2;
        continue;
      }
    }

    if (source[i] === '$') {
      let closeIdx = -1;
      for (let j = i + 1; j < len; j++) {
        if (source[j] === '\\' && source[j + 1] === '$') {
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
        const expr = source.slice(i + 1, closeIdx);
        parts.push(
          renderSegment(katex, expr, false, (msg) => {
            if (!firstError) firstError = msg;
          })
        );
        i = closeIdx + 1;
        continue;
      }
    }

    textBuf += source[i];
    i++;
  }

  flushText();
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
