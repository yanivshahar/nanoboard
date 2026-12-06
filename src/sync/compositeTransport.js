import { BaseTransport } from './transport.js';

/**
 * Combines multiple transports (e.g. Trystero WebRTC + local BroadcastChannel)
 * behind the single BaseTransport interface.
 */
export class CompositeTransport extends BaseTransport {
  /**
   * @param {BaseTransport[]} transports
   */
  constructor(transports) {
    super();
    this.transports = transports;
    /** @type {Map<BaseTransport, 'offline' | 'connecting' | 'online'>} */
    this._statuses = new Map();

    for (const t of this.transports) {
      this._statuses.set(t, 'offline');
      t.onMessage((ch, data, peerId) => this._emitMessage(ch, data, peerId));
      t.onPeerJoin((peerId) => this._emitPeerJoin(peerId));
      t.onPeerLeave((peerId) => this._emitPeerLeave(peerId));
      t.onStatus((status) => {
        this._statuses.set(t, status);
        this._emitAggregateStatus();
      });
    }
  }

  /** @param {string} roomId */
  async connect(roomId) {
    await Promise.all(this.transports.map((t) => t.connect(roomId)));
  }

  disconnect() {
    for (const t of this.transports) t.disconnect();
  }

  broadcast(channel, data) {
    for (const t of this.transports) t.broadcast(channel, data);
  }

  sendToPeer(peerId, channel, data) {
    for (const t of this.transports) t.sendToPeer(peerId, channel, data);
  }

  _emitAggregateStatus() {
    // Prefer the primary (first) transport's status if connecting/online, else any online transport
    const primary = this._statuses.get(this.transports[0]);
    if (primary === 'online' || primary === 'connecting') {
      this._emitStatus(primary);
      return;
    }
    for (const s of this._statuses.values()) {
      if (s === 'online') {
        this._emitStatus('online');
        return;
      }
    }
    this._emitStatus('offline');
  }
}
