import { makeId } from '../core/id.js';

const PEER_COLORS = ['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777'];
const PEER_TIMEOUT_MS = 25000;

/**
 * Coordinates LWW state synchronization, initial room handshake, live cursors,
 * live draft strokes, and peer presence over any Transport implementation.
 */
export class SyncEngine {
  /**
   * @param {{
   *   transport: import('./transport.js').BaseTransport,
   *   state: import('../core/state.js').BoardState,
   *   bus: ReturnType<import('../core/eventBus.js').createEventBus>,
   * }} deps
   */
  constructor({ transport, state, bus }) {
    this.transport = transport;
    this.state = state;
    this.bus = bus;

    this.clientId = makeId('c');
    const shortCode = this.clientId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
    this.clientName = `Peer ${shortCode}`;
    this.clientColor = PEER_COLORS[shortCode.charCodeAt(0) % PEER_COLORS.length];

    this.roomId = '';
    this.status = /** @type {'offline' | 'connecting' | 'online'} */ ('offline');

    /** @type {Map<string, { clientId: string, name: string, color: string, peerIds: Set<string>, lastSeen: number, syncedTo: boolean }>} */
    this.peers = new Map();

    this._lastCursorSent = 0;
    this._heartbeatTimer = null;

    this._bindTransport();
    this._bindState();

    window.addEventListener('beforeunload', () => {
      this._sendBye();
    });
  }

  /** @param {string} roomId */
  async joinRoom(roomId) {
    if (this.roomId) {
      this._sendBye();
    }
    this.peers.clear();
    this._emitPeers();

    this.roomId = roomId;
    await this.transport.connect(roomId);
    this._sendHello();

    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(() => {
      this._prunePeers();
      this.transport.broadcast('sync', {
        type: 'ping',
        clientId: this.clientId,
        name: this.clientName,
        color: this.clientColor,
      });
    }, 8000);
  }

  disconnect() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this._sendBye();
    this.transport.disconnect();
    this.peers.clear();
    this._emitPeers();
  }

  /**
   * Broadcast throttled cursor coordinates in world space.
   * @param {number} wx
   * @param {number} wy
   */
  sendCursor(wx, wy) {
    const now = Date.now();
    if (now - this._lastCursorSent < 80) return;
    this._lastCursorSent = now;
    this.transport.broadcast('ephem', {
      type: 'cursor',
      clientId: this.clientId,
      name: this.clientName,
      color: this.clientColor,
      wx: Math.round(wx * 10) / 10,
      wy: Math.round(wy * 10) / 10,
    });
  }

  /**
   * Broadcast an in-progress stroke draft (or null when finished/cancelled).
   * @param {import('../model/types.js').StrokeItem | null} stroke
   */
  sendDraftStroke(stroke) {
    this.transport.broadcast('ephem', {
      type: 'draft',
      clientId: this.clientId,
      stroke,
    });
  }

  /**
   * Broadcast an ephemeral live Math Ink LaTeX preview (or null when cleared/committed).
   * @param {{ wx: number, wy: number, latex: string, color: string } | null} draft
   */
  sendLatexDraft(draft) {
    this.transport.broadcast('ephem', {
      type: 'latexDraft',
      clientId: this.clientId,
      draft,
    });
  }

  _bindState() {
    this.bus.on('state:change', ({ source, items }) => {
      if (source !== 'local' || !items || items.length === 0) return;
      this.transport.broadcast('sync', {
        type: 'items',
        clientId: this.clientId,
        items,
      });
    });

    this.bus.on('config:change', ({ source, config }) => {
      if (source !== 'local' || !config || !config.updatedAt) return;
      this.transport.broadcast('sync', {
        type: 'config',
        clientId: this.clientId,
        config,
      });
    });
  }

  _bindTransport() {
    this.transport.onStatus((status) => {
      this.status = status;
      this.bus.emit('sync:status', { status });
      if (status === 'online' && this.roomId) {
        this._sendHello();
      }
    });

    this.transport.onPeerJoin((peerId) => {
      // Introduce ourselves and share our snapshot directly with the newly joined peer
      this.transport.sendToPeer(peerId, 'sync', {
        type: 'hello',
        clientId: this.clientId,
        name: this.clientName,
        color: this.clientColor,
      });
      this._sendSnapshot(peerId);
    });

    this.transport.onPeerLeave((peerId) => {
      let changed = false;
      for (const [cid, info] of this.peers.entries()) {
        if (info.peerIds.delete(peerId) && info.peerIds.size === 0) {
          this.peers.delete(cid);
          this.bus.emit('peer:leave', { clientId: cid });
          changed = true;
        }
      }
      if (changed) this._emitPeers();
    });

    this.transport.onMessage((channel, data, peerId) => {
      if (!data || typeof data !== 'object') return;
      if (data.clientId === this.clientId) return;

      if (channel === 'sync') {
        this._handleSyncMessage(data, peerId);
      } else if (channel === 'ephem') {
        this._handleEphemMessage(data, peerId);
      }
    });
  }

  _handleSyncMessage(data, peerId) {
    const cid = data.clientId;
    if (data.type === 'bye' && cid) {
      if (this.peers.delete(cid)) {
        this.bus.emit('peer:leave', { clientId: cid });
        this._emitPeers();
      }
      return;
    }

    const peer = cid ? this._touchPeer(cid, data.name, data.color, peerId) : null;

    if (data.type === 'hello') {
      // Reply with full state snapshot so late joiners or reconnected peers converge immediately
      if (peer) peer.syncedTo = true;
      this._sendSnapshot(peerId);
    } else if (data.type === 'ping') {
      if (peer && !peer.syncedTo) {
        peer.syncedTo = true;
        this._sendSnapshot(peerId);
      }
    } else if (data.type === 'config') {
      if (data.config && typeof data.config === 'object') {
        this.state.applyRemoteConfig(data.config, 'remote');
      }
    } else if (data.type === 'snapshot' || data.type === 'items') {
      if (data.config && typeof data.config === 'object') {
        this.state.applyRemoteConfig(data.config, 'remote');
      }
      if (Array.isArray(data.items) && data.items.length > 0) {
        this.state.applyRemoteItems(data.items, 'remote');
      }
      // Bidirectional convergence: if we haven't shared our snapshot with this peer yet, send it now
      if (data.type === 'snapshot' && peer && !peer.syncedTo) {
        peer.syncedTo = true;
        this._sendSnapshot(peerId);
      }
    }
  }

  /**
   * Send board snapshot in chunks of 25 items so large boards stay well under broker packet limits.
   * @param {string} peerId
   */
  _sendSnapshot(peerId) {
    const all = this.state.getSnapshot();
    const config = this.state.getConfigForSync();
    if (all.length === 0) {
      /** @type {Record<string, any>} */
      const msg = {
        type: 'snapshot',
        clientId: this.clientId,
        name: this.clientName,
        color: this.clientColor,
        items: [],
      };
      if (config) msg.config = config;
      this.transport.sendToPeer(peerId, 'sync', msg);
      return;
    }
    const CHUNK = 25;
    for (let i = 0; i < all.length; i += CHUNK) {
      /** @type {Record<string, any>} */
      const msg = {
        type: 'snapshot',
        clientId: this.clientId,
        name: this.clientName,
        color: this.clientColor,
        items: all.slice(i, i + CHUNK),
      };
      if (i === 0 && config) msg.config = config;
      this.transport.sendToPeer(peerId, 'sync', msg);
    }
  }

  _handleEphemMessage(data, peerId) {
    if (data.clientId) {
      this._touchPeer(data.clientId, data.name, data.color, peerId);
    }
    if (data.type === 'cursor') {
      this.bus.emit('remote:cursor', {
        clientId: data.clientId,
        name: data.name || 'Peer',
        color: data.color || '#2563eb',
        wx: data.wx,
        wy: data.wy,
      });
    } else if (data.type === 'draft') {
      this.bus.emit('remote:draft', {
        clientId: data.clientId,
        stroke: data.stroke || null,
      });
    } else if (data.type === 'latexDraft') {
      this.bus.emit('remote:latexDraft', {
        clientId: data.clientId,
        draft: data.draft || null,
      });
    }
  }

  _touchPeer(clientId, name, color, peerId) {
    let existing = this.peers.get(clientId);
    if (!existing) {
      existing = {
        clientId,
        name: name || 'Peer',
        color: color || '#2563eb',
        peerIds: new Set(peerId ? [peerId] : []),
        lastSeen: Date.now(),
        syncedTo: false,
      };
      this.peers.set(clientId, existing);
      this._emitPeers();
    } else {
      existing.lastSeen = Date.now();
      if (name) existing.name = name;
      if (color) existing.color = color;
      if (peerId) existing.peerIds.add(peerId);
    }
    return existing;
  }

  _prunePeers() {
    const now = Date.now();
    let changed = false;
    for (const [cid, info] of this.peers.entries()) {
      if (now - info.lastSeen > PEER_TIMEOUT_MS) {
        this.peers.delete(cid);
        this.bus.emit('peer:leave', { clientId: cid });
        changed = true;
      }
    }
    if (changed) this._emitPeers();
  }

  _sendHello() {
    this.transport.broadcast('sync', {
      type: 'hello',
      clientId: this.clientId,
      name: this.clientName,
      color: this.clientColor,
    });
  }

  _sendBye() {
    if (!this.roomId) return;
    this.transport.broadcast('sync', {
      type: 'bye',
      clientId: this.clientId,
    });
  }

  _emitPeers() {
    this.bus.emit('peers:change', {
      count: this.peers.size + 1, // include self
      remoteCount: this.peers.size,
      peers: Array.from(this.peers.values()).map(({ clientId, name, color }) => ({
        clientId,
        name,
        color,
      })),
    });
  }
}
