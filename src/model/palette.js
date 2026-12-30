/** @type {import('./types.js').PaletteKey[]} */
export const PALETTE_KEYS = ['ink', 'blue', 'red', 'green', 'amber', 'purple'];

/** @type {Record<import('./types.js').PaletteKey, string>} */
export const PALETTE_LABELS = {
  ink: 'Ink / Chalk',
  blue: 'Blue',
  red: 'Red',
  green: 'Green',
  amber: 'Amber',
  purple: 'Purple',
};

/** @type {import('./types.js').ThemeMode[]} */
export const THEME_MODES = ['whiteboard', 'yellow', 'blackboard'];

/** @type {Record<import('./types.js').ThemeMode, string>} */
export const THEME_LABELS = {
  whiteboard: 'Whiteboard',
  yellow: 'Yellow Pad',
  blackboard: 'Blackboard',
};

/** @type {Record<import('./types.js').ThemeMode, Record<import('./types.js').PaletteKey, string>>} */
export const THEME_COLORS = {
  whiteboard: {
    ink: '#18181b',
    blue: '#2563eb',
    red: '#dc2626',
    green: '#16a34a',
    amber: '#d97706',
    purple: '#7c3aed',
  },
  // Verified WCAG AA+ (>5.5:1) against #faf2cf canary legal-pad paper
  yellow: {
    ink: '#1c1917',
    blue: '#1d4ed8',
    red: '#b91c1c',
    green: '#147037',
    amber: '#9a4708',
    purple: '#6d28d9',
  },
  blackboard: {
    ink: '#f4f4ef',
    blue: '#60a5fa',
    red: '#f87171',
    green: '#4ade80',
    amber: '#fbbf24',
    purple: '#c084fc',
  },
};

/**
 * Single source of truth for canvas, notebook sheet, PDF, and LaTeX surface styling.
 * Hex values for export are pre-blended equivalents of the semi-transparent canvas tokens.
 */
export const SURFACE_TOKENS = {
  whiteboard: {
    paperBg: '#fafaf9',
    deskBg: '#e9e7e2',
    paperBorder: 'rgba(24, 24, 27, 0.12)',
    shadowSoft: 'rgba(15, 23, 42, 0.06)',
    shadowCore: 'rgba(15, 23, 42, 0.10)',
    dotRgb: '120, 113, 108',
    dotAlpha: 0.44,
    lineRgba: 'rgba(148, 163, 184, 0.36)',
    headerLineRgba: 'rgba(100, 116, 139, 0.48)',
    marginRgba: 'rgba(239, 68, 68, 0.25)',
    doubleHeaderRule: false,
    pageLabelColor: '#71717a',
    selectionColor: '#2563eb',
    // Solid hex equivalents for SVG/PDF & TikZ/LaTeX exports
    exportRuleHex: '#dbe2eb',
    exportHeaderRuleHex: '#b9c4d2',
    exportMarginHex: '#f6d0cf',
    exportDotHex: '#c6c2bd',
    exportFooterHex: '#71717a',
  },
  yellow: {
    paperBg: '#faf2cf',
    deskBg: '#e5dab7',
    paperBorder: 'rgba(92, 74, 34, 0.16)',
    shadowSoft: 'rgba(68, 52, 18, 0.07)',
    shadowCore: 'rgba(68, 52, 18, 0.12)',
    dotRgb: '138, 116, 62',
    dotAlpha: 0.42,
    lineRgba: 'rgba(88, 138, 168, 0.30)',
    headerLineRgba: 'rgba(88, 138, 168, 0.46)',
    marginRgba: 'rgba(204, 82, 82, 0.32)',
    doubleHeaderRule: true,
    pageLabelColor: '#786b51',
    selectionColor: '#1d4ed8',
    exportRuleHex: '#cad4c2',
    exportHeaderRuleHex: '#aebfc0',
    exportMarginHex: '#ebbdaa',
    exportDotHex: '#c8bc96',
    exportFooterHex: '#786b51',
  },
  blackboard: {
    paperBg: '#14191f',
    deskBg: '#0b0e13',
    paperBorder: 'rgba(244, 244, 239, 0.12)',
    shadowSoft: 'rgba(0, 0, 0, 0.26)',
    shadowCore: 'rgba(0, 0, 0, 0.44)',
    dotRgb: '148, 163, 184',
    dotAlpha: 0.36,
    lineRgba: 'rgba(148, 163, 184, 0.16)',
    headerLineRgba: 'rgba(148, 163, 184, 0.28)',
    marginRgba: 'rgba(248, 113, 113, 0.22)',
    doubleHeaderRule: false,
    pageLabelColor: '#64748b',
    selectionColor: '#60a5fa',
    exportRuleHex: '#28323e',
    exportHeaderRuleHex: '#384656',
    exportMarginHex: '#463339',
    exportDotHex: '#414d5c',
    exportFooterHex: '#64748b',
  },
};

/** @type {Record<import('./types.js').StrokeSize, number>} */
export const STROKE_SIZES = {
  sm: 2.2,
  md: 4.2,
  lg: 7.5,
};

/** @type {import('./types.js').StrokeSize[]} */
export const STROKE_SIZE_KEYS = ['sm', 'md', 'lg'];

/**
 * Normalize any persisted or external theme string to a valid ThemeMode.
 * @param {any} value
 * @returns {import('./types.js').ThemeMode}
 */
export function normalizeTheme(value) {
  if (value === 'blackboard' || value === 'yellow' || value === 'whiteboard') {
    return value;
  }
  return 'whiteboard';
}

/**
 * Cycle to the next surface theme: whiteboard -> yellow -> blackboard -> whiteboard.
 * @param {import('./types.js').ThemeMode} theme
 * @returns {import('./types.js').ThemeMode}
 */
export function nextTheme(theme) {
  const idx = THEME_MODES.indexOf(normalizeTheme(theme));
  return THEME_MODES[(idx + 1) % THEME_MODES.length];
}

/**
 * Resolve surface tokens for the active theme.
 * @param {import('./types.js').ThemeMode} [theme='whiteboard']
 */
export function resolveSurface(theme = 'whiteboard') {
  return SURFACE_TOKENS[normalizeTheme(theme)] || SURFACE_TOKENS.whiteboard;
}

/**
 * Resolve a semantic palette token to a theme-appropriate hex color.
 * @param {string} key
 * @param {import('./types.js').ThemeMode} [theme='whiteboard']
 * @returns {string}
 */
export function resolveColor(key, theme = 'whiteboard') {
  const table = THEME_COLORS[normalizeTheme(theme)] || THEME_COLORS.whiteboard;
  return table[key] || table.ink;
}

/**
 * Resolve a stroke size token to world-space pixels.
 * @param {string} size
 * @returns {number}
 */
export function resolveStrokeWidth(size) {
  return STROKE_SIZES[size] || STROKE_SIZES.md;
}
