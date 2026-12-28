const ROOM_PREFIX = 'nanoboard:v1:room:';
const THEME_KEY = 'nanoboard:v1:theme';
const GRID_KEY = 'nanoboard:v1:grid';
const AUTO_COMMIT_KEY = 'nanoboard:v1:mathInkAutoCommit';

/**
 * Load persisted theme preference ('whiteboard' | 'blackboard').
 * @returns {import('../model/types.js').ThemeMode}
 */
export function loadTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'blackboard' ? 'blackboard' : 'whiteboard';
  } catch {
    return 'whiteboard';
  }
}

/** @param {import('../model/types.js').ThemeMode} theme */
export function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore storage quota / private mode errors
  }
}

/** @returns {boolean} */
export function loadShowGrid() {
  try {
    const v = localStorage.getItem(GRID_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

/** @param {boolean} show */
export function saveShowGrid(show) {
  try {
    localStorage.setItem(GRID_KEY, show ? '1' : '0');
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
 * Load saved board items for a room from localStorage.
 * @param {string} roomId
 * @returns {import('../model/types.js').BoardItem[]}
 */
export function loadRoomSnapshot(roomId) {
  try {
    const raw = localStorage.getItem(ROOM_PREFIX + roomId);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return [];
    return parsed.items.filter(isValidBoardItem);
  } catch {
    return [];
  }
}

/**
 * Persist room snapshot to localStorage (only active items + recent tombstones to keep storage compact).
 * @param {string} roomId
 * @param {import('../core/state.js').BoardState} state
 */
export function saveRoomSnapshot(roomId, state) {
  try {
    const items = state.getAllActive();
    localStorage.setItem(
      ROOM_PREFIX + roomId,
      JSON.stringify({
        version: 1,
        roomId,
        savedAt: Date.now(),
        items,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Export active board items as a downloadable `.nanoboard.json` file.
 * @param {string} roomId
 * @param {import('../core/state.js').BoardState} state
 */
export function exportBoardJson(roomId, state) {
  const payload = {
    app: 'nanoboard',
    version: 1,
    roomId,
    exportedAt: new Date().toISOString(),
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
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Parse and validate an imported `.nanoboard.json` file.
 * @param {File} file
 * @returns {Promise<import('../model/types.js').BoardItem[]>}
 */
export async function importBoardJson(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  const rawItems = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(rawItems)) {
    throw new Error('Invalid nanoboard file: missing items array');
  }
  const valid = rawItems.filter(isValidBoardItem).map((item) => ({
    ...item,
    deleted: false,
  }));
  return valid;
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
