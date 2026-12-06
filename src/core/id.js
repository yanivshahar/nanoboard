/**
 * Shared ID generation and coordinate rounding helpers.
 */

/**
 * Generate a unique identifier (UUID when available, compact random fallback otherwise).
 * @param {string} [prefix='id']
 * @returns {string}
 */
export function makeId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/**
 * Round a coordinate to 2 decimal places to keep serialized strokes and nodes compact.
 * @param {number} n
 * @returns {number}
 */
export function round2(n) {
  return Math.round(n * 100) / 100;
}
