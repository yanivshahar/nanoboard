import { cloneItem } from './state.js?v=17';

const MAX_HISTORY = 100;

/**
 * Per-user undo/redo command stack.
 * Tracks only local user mutations so undoing never reverts collaborators' edits.
 */
export class HistoryManager {
  /**
   * @param {import('./state.js').BoardState} state
   * @param {() => string} getClientId
   * @param {{ emit: (event: string, payload?: any) => void }} [bus]
   */
  constructor(state, getClientId, bus = null) {
    this.state = state;
    this.getClientId = getClientId;
    this.bus = bus;
    /** @type {Array<{ before: Array<import('../model/types.js').BoardItem | null>, after: Array<import('../model/types.js').BoardItem> }>} */
    this.undoStack = [];
    /** @type {Array<{ before: Array<import('../model/types.js').BoardItem | null>, after: Array<import('../model/types.js').BoardItem> }>} */
    this.redoStack = [];
  }

  /**
   * Record a completed local mutation.
   * For newly created items, pass `before` as `[{ ...afterItem, deleted: true }]` (or `null` which is converted to a deleted tombstone of `after`).
   * @param {Array<import('../model/types.js').BoardItem | null>} before
   * @param {Array<import('../model/types.js').BoardItem>} after
   */
  push(before, after) {
    if (!after || after.length === 0) return;
    const normalizedBefore = after.map((afterItem, idx) => {
      const prev = before[idx];
      if (prev) return cloneItem(prev);
      return { ...cloneItem(afterItem), deleted: true };
    });
    const normalizedAfter = after.map(cloneItem);

    this.undoStack.push({ before: normalizedBefore, after: normalizedAfter });
    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
    this._notify();
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.state.upsertManyLocal(entry.before, this.getClientId());
    this.redoStack.push(entry);
    this._notify();
    return true;
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.state.upsertManyLocal(entry.after, this.getClientId());
    this.undoStack.push(entry);
    this._notify();
    return true;
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this._notify();
  }

  _notify() {
    if (this.bus) {
      this.bus.emit('history:change', {
        canUndo: this.canUndo(),
        canRedo: this.canRedo(),
      });
    }
  }
}
