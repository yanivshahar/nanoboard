import { BaseTransport } from './transport.js';

/**
 * Zero-latency same-browser multi-tab transport using the native BroadcastChannel API.
 * Enables instant multi-tab collaboration even offline or on localhost.
 */
export class BroadcastTransport extends BaseTransport {
  constructor() {
    super();
    /** @type {BroadcastChannel | null} */
    this._bc = null;
  }

  /** @param {string} roomId */
  async connect(roomId) {
    this.disconnect();
    if (typeof BroadcastChannel === 'undefined') {
      this._emitStatus('offline');
      return;
    }
    this._bc = new BroadcastChannel(`nanoboard-room:${roomId}`);
    this._bc.onmessage = (event) => {
      const msg = event.data;
      if (!msg || !msg.channel) return;
      const peerId = `tab:${msg.payload?.clientId || 'unknown'}`;
      this._emitMessage(msg.channel, msg.payload, peerId);
    };
    this._emitStatus('online');
  }

  disconnect() {
    if (this._bc) {
      this._bc.close();
      this._bc = null;
    }
    this._emitStatus('offline');
  }

  /**
   * @param {string} channel
   * @param {any} data
   */
  broadcast(channel, data) {
    if (!this._bc) return;
    try {
      this._bc.postMessage({ channel, payload: data });
    } catch {
      // Ignore closed channel errors
    }
  }

  /**
   * BroadcastChannel is fan-out; targeted messages are sent to the channel and filtered/merged idempotently.
   * @param {string} peerId
   * @param {string} channel
   * @param {any} data
   */
  sendToPeer(peerId, channel, data) {
    if (!peerId.startsWith('tab:')) return;
    this.broadcast(channel, data);
  }
}
