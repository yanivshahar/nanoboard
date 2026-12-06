/**
 * Abstract Transport base class for nanoboard real-time collaboration.
 * Implement this interface to plug in any backend (WebRTC, WebSocket, Supabase, Firebase, etc.)
 * without touching canvas, LaTeX, or document state logic.
 */
export class BaseTransport {
  constructor() {
    /** @type {Set<(channel: string, data: any, peerId: string) => void>} */
    this._messageHandlers = new Set();
    /** @type {Set<(peerId: string) => void>} */
    this._joinHandlers = new Set();
    /** @type {Set<(peerId: string) => void>} */
    this._leaveHandlers = new Set();
    /** @type {Set<(status: 'offline' | 'connecting' | 'online') => void>} */
    this._statusHandlers = new Set();
  }

  /** @param {string} _roomId */
  async connect(_roomId) {}

  disconnect() {}

  /**
   * @param {string} _channel
   * @param {any} _data
   */
  broadcast(_channel, _data) {}

  /**
   * @param {string} _peerId
   * @param {string} _channel
   * @param {any} _data
   */
  sendToPeer(_peerId, _channel, _data) {}

  /** @param {(channel: string, data: any, peerId: string) => void} fn */
  onMessage(fn) {
    this._messageHandlers.add(fn);
    return () => this._messageHandlers.delete(fn);
  }

  /** @param {(peerId: string) => void} fn */
  onPeerJoin(fn) {
    this._joinHandlers.add(fn);
    return () => this._joinHandlers.delete(fn);
  }

  /** @param {(peerId: string) => void} fn */
  onPeerLeave(fn) {
    this._leaveHandlers.add(fn);
    return () => this._leaveHandlers.delete(fn);
  }

  /** @param {(status: 'offline' | 'connecting' | 'online') => void} fn */
  onStatus(fn) {
    this._statusHandlers.add(fn);
    return () => this._statusHandlers.delete(fn);
  }

  _emitMessage(channel, data, peerId) {
    for (const fn of this._messageHandlers) fn(channel, data, peerId);
  }

  _emitPeerJoin(peerId) {
    for (const fn of this._joinHandlers) fn(peerId);
  }

  _emitPeerLeave(peerId) {
    for (const fn of this._leaveHandlers) fn(peerId);
  }

  _emitStatus(status) {
    for (const fn of this._statusHandlers) fn(status);
  }
}
