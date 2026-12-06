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
  blackboard: {
    ink: '#f4f4ef',
    blue: '#60a5fa',
    red: '#f87171',
    green: '#4ade80',
    amber: '#fbbf24',
    purple: '#c084fc',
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
 * Resolve a semantic palette token to a theme-appropriate hex color.
 * @param {string} key
 * @param {import('./types.js').ThemeMode} theme
 * @returns {string}
 */
export function resolveColor(key, theme = 'whiteboard') {
  const table = THEME_COLORS[theme] || THEME_COLORS.whiteboard;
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
