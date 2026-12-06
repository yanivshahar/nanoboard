import { BaseTransport } from './transport.js';
import { deriveRoomCrypto, encryptPayload, decryptPayload } from './crypto.js';
import {
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  MqttPacketParser,
} from './mqttCodec.js';
import { makeId } from '../core/id.js';

/** Primary WSS brokers connected in parallel (8884 + port 443 for strict firewalls). */
const PRIMARY_BROKERS = [
  { url: 'wss://broker.hivemq.com:8884/mqtt' },
  { url: 'wss://public.cloud.shiftr.io/', username: 'public', password: 'public' },
];

/** Fallback broker if neither primary connects promptly. */
const FALLBACK_BROKER = { url: 'wss://broker.emqx.io:8084/mqtt' };

const KEEPALIVE_MS = 20000;
const DEDUP_MAX = 512;

/**
 * Static, zero-dependency, end-to-end encrypted WebSocket relay transport.
 * Works reliably across Phone (4G/5G CGNAT) <-> PC (Wi-Fi/VPN/firewall) with no TURN server.
 */
export class MqttRelayTransport extends BaseTransport {
  constructor() {
    super();
    this._roomId = '';
    this._topic = '';
    /** @type {CryptoKey | null} */
    this._key = null;
    this._connectSeq = 0;

    /** @type {Map<string, { cfg: any, ws: WebSocket | null, ready: boolean, parser: MqttPacketParser, backoff: number, retryTimer: any, pingTimer: any }>} */
    this._conns = new Map();
    this._fallbackTimer = null;
    this._seenMids = new Set();

    this._onResume = () => {
      if (!this._roomId) return;
      for (const conn of this._conns.values()) {
        if (!conn.ws || conn.ws.readyState === WebSocket.CLOSED || conn.ws.readyState === WebSocket.CLOSING) {
          conn.backoff = 1500;
          this._openBroker(conn);
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this._onResume);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this._onResume();
      });
    }
  }

  /** @param {string} roomId */
  async connect(roomId) {
    this.disconnect();
    const seq = ++this._connectSeq;
    this._roomId = roomId;
    this._emitStatus('connecting');

    const { topicHash, key } = await deriveRoomCrypto(roomId);
    if (seq !== this._connectSeq) return;

    this._topic = `nb1/${topicHash}`;
    this._key = key;

    for (const cfg of PRIMARY_BROKERS) {
      this._addBroker(cfg);
    }

    this._fallbackTimer = setTimeout(() => {
      if (seq !== this._connectSeq) return;
      if (!this._hasReadyBroker()) {
        this._addBroker(FALLBACK_BROKER);
      }
    }, 5000);
  }

  disconnect() {
    this._connectSeq++;
    this._roomId = '';
    this._topic = '';
    this._key = null;
    if (this._fallbackTimer) {
      clearTimeout(this._fallbackTimer);
      this._fallbackTimer = null;
    }
    for (const conn of this._conns.values()) {
      clearTimeout(conn.retryTimer);
      clearInterval(conn.pingTimer);
      if (conn.ws) {
        conn.ws.onopen = conn.ws.onmessage = conn.ws.onerror = conn.ws.onclose = null;
        try {
          if (conn.ws.readyState === WebSocket.OPEN) {
            conn.ws.send(new Uint8Array([0xe0, 0x00])); // MQTT DISCONNECT
          }
          conn.ws.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    this._conns.clear();
    this._seenMids.clear();
    this._emitStatus('offline');
  }

  /**
   * @param {string} channel
   * @param {any} data
   */
  broadcast(channel, data) {
    this._sendEnvelope({ mid: makeId('m'), ch: channel, to: null, data });
  }

  /**
   * @param {string} peerId
   * @param {string} channel
   * @param {any} data
   */
  sendToPeer(peerId, channel, data) {
    if (!peerId.startsWith('mqtt:')) return;
    this._sendEnvelope({ mid: makeId('m'), ch: channel, to: peerId, data });
  }

  async _sendEnvelope(envelope) {
    if (!this._topic || !this._hasReadyBroker()) return;
    this._rememberMid(envelope.mid);
    const encrypted = await encryptPayload(this._key, envelope);
    if (!this._topic) return;
    const packet = buildPublishPacket(this._topic, encrypted);

    for (const conn of this._conns.values()) {
      if (conn.ready && conn.ws && conn.ws.readyState === WebSocket.OPEN) {
        try {
          conn.ws.send(packet);
        } catch {
          // Ignore transient send errors
        }
      }
    }
  }

  _addBroker(cfg) {
    if (this._conns.has(cfg.url)) return;
    const conn = {
      cfg,
      ws: null,
      ready: false,
      parser: new MqttPacketParser(),
      backoff: 1500,
      retryTimer: null,
      pingTimer: null,
    };
    this._conns.set(cfg.url, conn);
    this._openBroker(conn);
  }

  _openBroker(conn) {
    if (!this._roomId) return;
    clearTimeout(conn.retryTimer);
    clearInterval(conn.pingTimer);
    conn.ready = false;
    conn.parser = new MqttPacketParser();

    const seq = this._connectSeq;
    let ws;
    try {
      ws = new WebSocket(conn.cfg.url, 'mqtt');
    } catch {
      this._scheduleReconnect(conn, seq);
      return;
    }
    ws.binaryType = 'arraybuffer';
    conn.ws = ws;

    ws.onopen = () => {
      if (seq !== this._connectSeq) {
        ws.close();
        return;
      }
      const mqttClientId = `nb_${Math.random().toString(36).slice(2, 12)}`;
      ws.send(
        buildConnectPacket(mqttClientId, {
          username: conn.cfg.username,
          password: conn.cfg.password,
          keepAliveSec: 30,
        })
      );
    };

    ws.onmessage = (event) => {
      if (seq !== this._connectSeq) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      const packets = conn.parser.push(new Uint8Array(event.data));
      for (const pkt of packets) {
        if (pkt.type === 2) {
          if (pkt.body.length >= 2 && pkt.body[1] === 0) {
            ws.send(buildSubscribePacket(1, this._topic));
          } else {
            ws.close();
          }
        } else if (pkt.type === 9) {
          conn.ready = true;
          conn.backoff = 1500;
          conn.pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
              } catch {
                // Ignore
              }
            }
          }, KEEPALIVE_MS);
          this._emitStatus('online');
        } else if (pkt.type === 3 && pkt.payload) {
          this._handleEncryptedFrame(pkt.payload, seq);
        }
      }
    };

    ws.onerror = () => {};

    ws.onclose = () => {
      if (seq !== this._connectSeq) return;
      clearInterval(conn.pingTimer);
      const wasOnline = this._hasReadyBroker();
      conn.ready = false;
      if (wasOnline && !this._hasReadyBroker()) {
        this._emitStatus('connecting');
      }
      this._scheduleReconnect(conn, seq);
    };
  }

  _scheduleReconnect(conn, seq) {
    if (seq !== this._connectSeq) return;
    const delay = conn.backoff;
    conn.backoff = Math.min(conn.backoff * 2, 12000);
    conn.retryTimer = setTimeout(() => {
      if (seq === this._connectSeq) {
        this._openBroker(conn);
      }
    }, delay);
  }

  async _handleEncryptedFrame(bytes, seq) {
    const env = await decryptPayload(this._key, bytes);
    if (seq !== this._connectSeq || !env || typeof env !== 'object') return;
    if (!env.mid || !env.ch || !env.data) return;
    if (this._seenMids.has(env.mid)) return;
    this._rememberMid(env.mid);

    const peerId = `mqtt:${env.data.clientId || 'unknown'}`;
    this._emitMessage(env.ch, env.data, peerId);
  }

  _rememberMid(mid) {
    this._seenMids.add(mid);
    if (this._seenMids.size > DEDUP_MAX) {
      const oldest = this._seenMids.values().next().value;
      if (oldest !== undefined) this._seenMids.delete(oldest);
    }
  }

  _hasReadyBroker() {
    for (const conn of this._conns.values()) {
      if (conn.ready) return true;
    }
    return false;
  }
}
