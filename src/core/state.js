import { createDefaultBoardConfig, sanitizeBoardConfig } from '../model/notebook.js?v=17';

/**
 * Deep-clone a plain JSON board item.
 * @template T
 * @param {T} obj
 * @returns {T}
 */
export function cloneItem(obj) {
  if (!obj) return obj;
  if (typeof structuredClone === 'function') {
    return structuredClone(obj);
  }
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Deterministic Last-Write-Wins (LWW) comparison for board items.
 * Accepts incoming if no existing record, newer updatedAt, or same updatedAt with lexicographically greater updatedBy.
 * @param {import('../model/types.js').BoardItem | undefined} existing
 * @param {import('../model/types.js').BoardItem} incoming
 * @returns {boolean}
 */
export function shouldAcceptItem(existing, incoming) {
  if (!incoming || typeof incoming.id !== 'string') return false;
  if (!existing) return true;
  if (incoming.updatedAt > existing.updatedAt) return true;
  if (incoming.updatedAt < existing.updatedAt) return false;
  const inBy = String(incoming.updatedBy || '');
  const exBy = String(existing.updatedBy || '');
  return inBy > exBy;
}

/**
 * Deterministic LWW comparison for room-level BoardConfig.
 * Unconfigured local defaults (`updatedAt === 0`) always yield to any configured record (`updatedAt > 0`).
 * @param {import('../model/types.js').BoardConfig | null | undefined} existing
 * @param {import('../model/types.js').BoardConfig | null | undefined} incoming
 * @returns {boolean}
 */
export function shouldAcceptConfig(existing, incoming) {
  if (!incoming || typeof incoming !== 'object') return false;
  const inTs = typeof incoming.updatedAt === 'number' && Number.isFinite(incoming.updatedAt) ? incoming.updatedAt : 0;
  if (inTs <= 0) return false;
  if (!existing) return true;
  const exTs = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0;
  if (inTs > exTs) return true;
  if (inTs < exTs) return false;
  const inBy = String(incoming.updatedBy || '');
  const exBy = String(existing.updatedBy || '');
  return inBy > exBy;
}

/**
 * CRDT-friendly LWW document store for all board items (strokes, LaTeX nodes)
 * plus a separate LWW room configuration record (layout, pageCount, pattern).
 */
export class BoardState {
  /**
   * @param {{ emit: (event: string, payload?: any) => void }} [bus]
   */
  constructor(bus = null) {
    this.bus = bus;
    /** @type {Map<string, import('../model/types.js').BoardItem>} */
    this.items = new Map();
    /** @type {import('../model/types.js').BoardConfig} */
    this.config = createDefaultBoardConfig();
    this._lastTimestamp = 0;
  }

  /**
   * Monotonic millisecond timestamp so rapid sequential local edits always strictly increase.
   * @returns {number}
   */
  nextTimestamp() {
    const now = Date.now();
    this._lastTimestamp = now > this._lastTimestamp ? now : this._lastTimestamp + 1;
    return this._lastTimestamp;
  }

  /**
   * Return a cloned copy of the current room configuration.
   * @returns {import('../model/types.js').BoardConfig}
   */
  getConfig() {
    return { ...this.config };
  }

  /**
   * Whether this room has an explicit persisted or synced configuration.
   * @returns {boolean}
   */
  hasExplicitConfig() {
    return this.config.updatedAt > 0;
  }

  /**
   * Return config suitable for peer sync, or `null` if this room is still on unconfigured defaults.
   * @returns {import('../model/types.js').BoardConfig | null}
   */
  getConfigForSync() {
    return this.config.updatedAt > 0 ? { ...this.config } : null;
  }

  /**
   * Update room configuration locally with a fresh monotonic LWW timestamp.
   * @param {Partial<Pick<import('../model/types.js').BoardConfig, 'layout' | 'orientation' | 'pageCount' | 'pattern'>>} patch
   * @param {string} clientId
   * @returns {import('../model/types.js').BoardConfig}
   */
  updateConfigLocal(patch, clientId) {
    const next = sanitizeBoardConfig({
      ...this.config,
      ...patch,
      updatedAt: this.nextTimestamp(),
      updatedBy: clientId,
    });
    this.config = next;
    this._emitConfig('local');
    return { ...this.config };
  }

  /**
   * Merge a remote or stored BoardConfig using deterministic LWW rules.
   * @param {any} incoming
   * @param {'remote' | 'storage'} [source='remote']
   * @returns {boolean} true if accepted
   */
  applyRemoteConfig(incoming, source = 'remote') {
    if (!incoming || typeof incoming !== 'object') return false;
    const sanitized = sanitizeBoardConfig(incoming);
    if (!shouldAcceptConfig(this.config, sanitized)) return false;
    this.config = sanitized;
    if (sanitized.updatedAt > this._lastTimestamp) {
      this._lastTimestamp = sanitized.updatedAt;
    }
    this._emitConfig(source);
    return true;
  }

  /**
   * @param {string} id
   * @returns {import('../model/types.js').BoardItem | undefined}
   */
  get(id) {
    return this.items.get(id);
  }

  /**
   * Returns all items including tombstones (for full-state sync).
   * @returns {import('../model/types.js').BoardItem[]}
   */
  getAll() {
    return Array.from(this.items.values());
  }

  /**
   * Returns all non-deleted drawable items in insertion order.
   * @returns {import('../model/types.js').BoardItem[]}
   */
  getAllActive() {
    const active = [];
    for (const item of this.items.values()) {
      if (!item.deleted) active.push(item);
    }
    return active;
  }

  /**
   * Deep-cloned snapshot of all items (including tombstones) for peer handshake or persistence.
   * @returns {import('../model/types.js').BoardItem[]}
   */
  getSnapshot() {
    return this.getAll().map(cloneItem);
  }

  /**
   * Upsert a local item with a fresh monotonic timestamp.
   * @param {Omit<import('../model/types.js').BoardItem, 'updatedAt' | 'updatedBy'> & Partial<Pick<import('../model/types.js').BoardItem, 'updatedAt' | 'updatedBy'>>} item
   * @param {string} clientId
   * @returns {import('../model/types.js').BoardItem}
   */
  upsertLocal(item, clientId) {
    const record = cloneItem({
      ...item,
      deleted: Boolean(item.deleted),
      updatedAt: this.nextTimestamp(),
      updatedBy: clientId,
    });
    this.items.set(record.id, record);
    this._emit('local', [record]);
    return record;
  }

  /**
   * Batch-upsert multiple local items (e.g. undo/redo, clear, import) in a single event.
   * @param {Array<import('../model/types.js').BoardItem>} items
   * @param {string} clientId
   * @returns {import('../model/types.js').BoardItem[]}
   */
  upsertManyLocal(items, clientId) {
    const updated = [];
    for (const item of items) {
      const record = cloneItem({
        ...item,
        deleted: Boolean(item.deleted),
        updatedAt: this.nextTimestamp(),
        updatedBy: clientId,
      });
      this.items.set(record.id, record);
      updated.push(record);
    }
    if (updated.length > 0) {
      this._emit('local', updated);
    }
    return updated;
  }

  /**
   * Soft-delete an item locally (writes tombstone so peers converge).
   * @param {string} id
   * @param {string} clientId
   * @returns {import('../model/types.js').BoardItem | null}
   */
  deleteLocal(id, clientId) {
    const existing = this.items.get(id);
    if (!existing || existing.deleted) return null;
    const tombstone = cloneItem({
      ...existing,
      deleted: true,
      updatedAt: this.nextTimestamp(),
      updatedBy: clientId,
    });
    this.items.set(id, tombstone);
    this._emit('local', [tombstone]);
    return tombstone;
  }

  /**
   * Soft-delete all active drawable items locally (preserves room config).
   * @param {string} clientId
   * @returns {{ before: import('../model/types.js').BoardItem[], after: import('../model/types.js').BoardItem[] }}
   */
  clearLocal(clientId) {
    const active = this.getAllActive();
    if (active.length === 0) return { before: [], after: [] };
    const before = active.map(cloneItem);
    const after = active.map((item) => ({
      ...cloneItem(item),
      deleted: true,
    }));
    const saved = this.upsertManyLocal(after, clientId);
    return { before, after: saved.map(cloneItem) };
  }

  /**
   * Merge remote or storage items using deterministic LWW rules.
   * @param {import('../model/types.js').BoardItem[]} incomingItems
   * @param {'remote' | 'storage'} [source='remote']
   * @returns {import('../model/types.js').BoardItem[]} items that were actually accepted
   */
  applyRemoteItems(incomingItems, source = 'remote') {
    if (!Array.isArray(incomingItems) || incomingItems.length === 0) return [];
    const accepted = [];
    for (const incoming of incomingItems) {
      const existing = this.items.get(incoming?.id);
      if (shouldAcceptItem(existing, incoming)) {
        const copy = cloneItem(incoming);
        this.items.set(copy.id, copy);
        if (copy.updatedAt > this._lastTimestamp) {
          this._lastTimestamp = copy.updatedAt;
        }
        accepted.push(copy);
      }
    }
    if (accepted.length > 0) {
      this._emit(source, accepted);
    }
    return accepted;
  }

  /**
   * Replace all in-memory items and room configuration when switching rooms.
   * @param {import('../model/types.js').BoardItem[]} [items=[]]
   * @param {import('../model/types.js').BoardConfig | null} [config=null]
   * @param {Partial<import('../model/types.js').BoardConfig>} [defaults]
   */
  resetForRoom(items = [], config = null, defaults = {}) {
    this.items.clear();
    this._lastTimestamp = 0;
    for (const item of items) {
      if (item && typeof item.id === 'string') {
        const copy = cloneItem(item);
        this.items.set(copy.id, copy);
        if (copy.updatedAt > this._lastTimestamp) {
          this._lastTimestamp = copy.updatedAt;
        }
      }
    }

    if (config && typeof config === 'object') {
      const sanitized = sanitizeBoardConfig(config);
      this.config = sanitized;
      if (sanitized.updatedAt > this._lastTimestamp) {
        this._lastTimestamp = sanitized.updatedAt;
      }
    } else {
      this.config = createDefaultBoardConfig({
        ...defaults,
        updatedAt: 0,
        updatedBy: '',
      });
    }

    this._emitConfig('storage');
    this._emit('storage', this.getAll());
  }

  /**
   * @param {'local' | 'remote' | 'storage'} source
   * @param {import('../model/types.js').BoardItem[]} items
   */
  _emit(source, items) {
    if (!this.bus) return;
    this.bus.emit('state:change', {
      source,
      items,
      changedIds: items.map((i) => i.id),
    });
  }

  /**
   * @param {'local' | 'remote' | 'storage'} source
   */
  _emitConfig(source) {
    if (!this.bus) return;
    this.bus.emit('config:change', {
      source,
      config: { ...this.config },
    });
  }
}
