import { normalizeTheme } from '../model/palette.js?v=14';
import {
  isValidBoardConfig,
  normalizePattern,
  sanitizeBoardConfig,
} from '../model/notebook.js?v=17';

const ROOM_PREFIX = 'nanoboard:v1:room:';
const THEME_KEY = 'nanoboard:v1:theme';
const PATTERN_KEY = 'nanoboard:v1:pattern';
const LEGACY_GRID_KEY = 'nanoboard:v1:grid';
const AUTO_COMMIT_KEY = 'nanoboard:v1:mathInkAutoCommit';

/**
 * Load persisted theme preference ('whiteboard' | 'yellow' | 'blackboard').
 * @returns {import('../model/types.js').ThemeMode}
 */
export function loadTheme() {
  try {
    return normalizeTheme(localStorage.getItem(THEME_KEY));
  } catch {
    return 'whiteboard';
  }
}

/** @param {import('../model/types.js').ThemeMode} theme */
export function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, normalizeTheme(theme));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

/**
 * Load user's default paper pattern for unconfigured rooms ('blank' | 'dotted' | 'lines').
 * Migrates seamlessly from legacy boolean `nanoboard:v1:grid` if no pattern key exists yet.
 * @returns {import('../model/types.js').PaperPattern}
 */
export function loadDefaultPattern() {
  try {
    const v = localStorage.getItem(PATTERN_KEY);
    if (v !== null) return normalizePattern(v);
    const legacy = localStorage.getItem(LEGACY_GRID_KEY);
    if (legacy === '0') return 'blank';
    return 'dotted';
  } catch {
    return 'dotted';
  }
}

/** @param {import('../model/types.js').PaperPattern} pattern */
export function saveDefaultPattern(pattern) {
  try {
    const normalized = normalizePattern(pattern);
    localStorage.setItem(PATTERN_KEY, normalized);
    localStorage.setItem(LEGACY_GRID_KEY, normalized === 'blank' ? '0' : '1');
  } catch {
    // Ignore
  }
}

/** @returns {boolean} */
export function loadMathInkAutoCommit() {
  try {
    const v = localStorage.getItem(AUTO_COMMIT_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

/** @param {boolean} enabled */
export function saveMathInkAutoCommit(enabled) {
  try {
    localStorage.setItem(AUTO_COMMIT_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore
  }
}

/**
 * Load saved board items and optional room configuration for a room from localStorage.
 * Backward compatible with v1 snapshots that only store `{ items }`.
 * @param {string} roomId
 * @returns {{ items: import('../model/types.js').BoardItem[], config: import('../model/types.js').BoardConfig | null }}
 */
export function loadRoomSnapshot(roomId) {
  try {
    const raw = localStorage.getItem(ROOM_PREFIX + roomId);
    if (!raw) return { items: [], config: null };
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return { items: [], config: null };
    const items = parsed.items.filter(isValidBoardItem);
    const config =
      parsed.config && isValidBoardConfig(parsed.config)
        ? sanitizeBoardConfig(parsed.config)
        : null;
    return { items, config };
  } catch {
    return { items: [], config: null };
  }
}

/**
 * Persist room snapshot (active items + explicit room config) to localStorage.
 * @param {string} roomId
 * @param {import('../core/state.js').BoardState} state
 */
export function saveRoomSnapshot(roomId, state) {
  try {
    const items = state.getAllActive();
    const config = state.getConfigForSync();
    /** @type {Record<string, any>} */
    const payload = {
      version: 2,
      roomId,
      savedAt: Date.now(),
      items,
    };
    if (config) {
      payload.config = config;
    }
    localStorage.setItem(ROOM_PREFIX + roomId, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Export active board items + room notebook config as a downloadable `.nanoboard.json` file.
 * Forward-compatible with v1 clients (which read `parsed.items` and ignore `config`).
 * @param {string} roomId
 * @param {import('../core/state.js').BoardState} state
 */
export function exportBoardJson(roomId, state) {
  const cfg = state.getConfig();
  const payload = {
    app: 'nanoboard',
    version: 2,
    roomId,
    exportedAt: new Date().toISOString(),
    config: {
      layout: cfg.layout,
      orientation: cfg.orientation,
      pageCount: cfg.pageCount,
      pattern: cfg.pattern,
    },
    items: state.getAllActive(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${roomId || 'board'}.nanoboard.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * Parse and validate an imported `.nanoboard.json` file (supports v1 and v2 formats).
 * @param {File} file
 * @returns {Promise<{ items: import('../model/types.js').BoardItem[], config: Pick<import('../model/types.js').BoardConfig, 'layout' | 'orientation' | 'pageCount' | 'pattern'> | null }>}
 */
export async function importBoardJson(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  const rawItems = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(rawItems)) {
    throw new Error('Invalid nanoboard file: missing items array');
  }
  const items = rawItems.filter(isValidBoardItem).map((item) => ({
    ...item,
    deleted: false,
  }));
  let config = null;
  if (parsed && !Array.isArray(parsed) && parsed.config && isValidBoardConfig(parsed.config)) {
    const clean = sanitizeBoardConfig(parsed.config);
    config = {
      layout: clean.layout,
      orientation: clean.orientation,
      pageCount: clean.pageCount,
      pattern: clean.pattern,
    };
  }
  return { items, config };
}

/**
 * @param {any} item
 * @returns {boolean}
 */
export function isValidBoardItem(item) {
  if (!item || typeof item !== 'object' || typeof item.id !== 'string') return false;
  if (item.type === 'stroke') {
    return Array.isArray(item.points) && item.points.length > 0;
  }
  if (item.type === 'latex') {
    return typeof item.x === 'number' && typeof item.y === 'number' && typeof item.content === 'string';
  }
  return false;
}
