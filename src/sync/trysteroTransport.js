import { BaseTransport } from './transport.js';

const APP_ID = 'nanoboard-v1';

/**
 * 100% static serverless WebRTC room transport powered by Trystero v0.27 (@trystero-p2p/nostr).
 * Requires zero backend servers, zero API keys, and gracefully degrades if offline.
 */
export class TrysteroTransport extends BaseTransport {
  constructor() {
    super();
    this._room = null;
    this._actions = new Map();
    this._unsubs = [];
    this._connectSeq = 0;
  }

  /** @param {string} roomId */
  async connect(roomId) {
    this.disconnect();
    const seq = ++this._connectSeq;
    this._emitStatus('connecting');

    try {
      const mod = await import('trystero');
      if (seq !== this._connectSeq) return;

      const room = mod.joinRoom({ appId: APP_ID, identity: 'none' }, roomId);
      this._room = room;

      const syncAction = room.makeAction('sync');
      const ephemAction = room.makeAction('ephem');
      this._actions.set('sync', syncAction);
      this._actions.set('ephem', ephemAction);

      const unsubSync = syncAction.onMessage((data, ctx) => {
        this._emitMessage('sync', data, `rtc:${ctx.peerId}`);
      });
      const unsubEphem = ephemAction.onMessage((data, ctx) => {
        this._emitMessage('ephem', data, `rtc:${ctx.peerId}`);
      });
      const unsubJoin = room.onPeerJoin(({ peerId }) => {
        this._emitPeerJoin(`rtc:${peerId}`);
      });
      const unsubLeave = room.onPeerLeave(({ peerId }) => {
        this._emitPeerLeave(`rtc:${peerId}`);
      });
      const unsubErr = typeof room.onError === 'function'
        ? room.onError((err) => {
            console.warn('[nanoboard/trystero]', err);
          })
        : null;

      this._unsubs = [unsubSync, unsubEphem, unsubJoin, unsubLeave, unsubErr].filter(
        (fn) => typeof fn === 'function'
      );

      this._emitStatus('online');
    } catch (err) {
      if (seq !== this._connectSeq) return;
      console.warn('[nanoboard/trystero] Unable to connect P2P relays (running locally):', err);
      this._emitStatus('offline');
    }
  }

  disconnect() {
    this._connectSeq++;
    for (const unsub of this._unsubs) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    this._unsubs = [];
    this._actions.clear();
    if (this._room) {
      try {
        this._room.leave();
      } catch {
        // Ignore leave errors
      }
      this._room = null;
    }
    this._emitStatus('offline');
  }

  /**
   * @param {string} channel
   * @param {any} data
   */
  broadcast(channel, data) {
    const action = this._actions.get(channel);
    if (!action) return;
    Promise.resolve(action.send(data)).catch(() => {});
  }

  /**
   * @param {string} peerId
   * @param {string} channel
   * @param {any} data
   */
  sendToPeer(peerId, channel, data) {
    if (!peerId.startsWith('rtc:')) return;
    const rawPeerId = peerId.slice(4);
    const action = this._actions.get(channel);
    if (!action) return;
    Promise.resolve(action.send(data, { target: rawPeerId })).catch(() => {});
  }
}
