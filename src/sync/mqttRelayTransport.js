import { BaseTransport } from './transport.js';
import { deriveRoomCrypto, encryptPayload, decryptPayload } from './crypto.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Primary WSS brokers connected in parallel (8884 + port 443 for strict firewalls). */
const PRIMARY_BROKERS = [
  { url: 'wss://broker.hivemq.com:8884/mqtt' },
  { url: 'wss://public.cloud.shiftr.io/', username: 'public', password: 'public' },
];

/** Fallback broker if neither primary connects promptly. */
const FALLBACK_BROKER = { url: 'wss://broker.emqx.io:8084/mqtt' };

const KEEPALIVE_MS = 20000;
const DEDUP_MAX = 512;

// ---------------------------------------------------------------------------
// Minimal standards-compliant MQTT 3.1.1 binary packet helpers (zero deps)
// ---------------------------------------------------------------------------

/**
 * Encode MQTT variable-length Remaining Length field (1..4 bytes).
 * @param {number} len
 * @returns {Uint8Array}
 */
export function encodeRemainingLength(len) {
  const bytes = [];
  let x = len;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return new Uint8Array(bytes);
}

/** @param {string} str */
function encodeMqttString(str) {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

/** @param {Uint8Array[]} parts */
function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Build an MQTT 3.1.1 CONNECT packet.
 * @param {string} clientId
 * @param {{ username?: string, password?: string, keepAliveSec?: number }} [opts]
 * @returns {Uint8Array}
 */
export function buildConnectPacket(clientId, opts = {}) {
  const keepAlive = opts.keepAliveSec ?? 30;
  let flags = 0x02; // Clean session
  const payloadParts = [encodeMqttString(clientId)];
  if (opts.username !== undefined) {
    flags |= 0x80;
    payloadParts.push(encodeMqttString(opts.username));
  }
  if (opts.password !== undefined) {
    flags |= 0x40;
    payloadParts.push(encodeMqttString(opts.password));
  }
  const variableHeader = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04,                               // Protocol level 4 (3.1.1)
    flags,
    (keepAlive >> 8) & 0xff,
    keepAlive & 0xff,
  ]);
  const body = concatBytes([variableHeader, ...payloadParts]);
  return concatBytes([new Uint8Array([0x10]), encodeRemainingLength(body.length), body]);
}

/**
 * Build an MQTT 3.1.1 SUBSCRIBE packet (QoS 0).
 * @param {number} packetId
 * @param {string} topic
 * @returns {Uint8Array}
 */
export function buildSubscribePacket(packetId, topic) {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const body = concatBytes([pid, encodeMqttString(topic), new Uint8Array([0x00])]);
  return concatBytes([new Uint8Array([0x82]), encodeRemainingLength(body.length), body]);
}

/**
 * Build an MQTT 3.1.1 PUBLISH packet (QoS 0).
 * @param {string} topic
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
export function buildPublishPacket(topic, payload) {
  const body = concatBytes([encodeMqttString(topic), payload]);
  return concatBytes([new Uint8Array([0x30]), encodeRemainingLength(body.length), body]);
}

/**
 * Streaming MQTT 3.1.1 packet parser supporting multi-byte lengths and fragmented chunks.
 */
export class MqttPacketParser {
  constructor() {
    this._buf = new Uint8Array(0);
  }

  /**
   * Feed a binary chunk and return all complete decoded MQTT packets.
   * @param {Uint8Array} chunk
   * @returns {Array<{ type: number, flags: number, body: Uint8Array, topic?: string, payload?: Uint8Array }>}
   */
  push(chunk) {
    if (chunk.length === 0) return [];
    this._buf = this._buf.length === 0 ? chunk : concatBytes([this._buf, chunk]);
    const packets = [];

    while (this._buf.length >= 2) {
      const header = this._buf[0];
      const type = header >> 4;
      const flags = header & 0x0f;

      let multiplier = 1;
      let remainingLength = 0;
      let pos = 1;
      let completeHeader = false;

      while (pos < this._buf.length && pos <= 4) {
        const encoded = this._buf[pos++];
        remainingLength += (encoded & 0x7f) * multiplier;
        if ((encoded & 0x80) === 0) {
          completeHeader = true;
          break;
        }
        multiplier *= 128;
      }

      if (!completeHeader) break;
      const totalLen = pos + remainingLength;
      if (this._buf.length < totalLen) break;

      const body = this._buf.slice(pos, totalLen);
      this._buf = this._buf.slice(totalLen);

      const pkt = { type, flags, body };
      if (type === 3 && body.length >= 2) {
        // PUBLISH
        const topicLen = (body[0] << 8) | body[1];
        const qos = (flags >> 1) & 0x03;
        const payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
        if (payloadStart <= body.length) {
          pkt.topic = textDecoder.decode(body.subarray(2, 2 + topicLen));
          pkt.payload = body.subarray(payloadStart);
        }
      }
      packets.push(pkt);
    }

    return packets;
  }
}

// ---------------------------------------------------------------------------
// E2EE MQTT-over-WSS Transport
// ---------------------------------------------------------------------------

function makeMsgId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/**
 * 100% static, zero-dependency, end-to-end encrypted WebSocket relay transport.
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

    // If neither primary broker reaches SUBACK within 5s, also try the fallback broker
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
    this._sendEnvelope({ mid: makeMsgId(), ch: channel, to: null, data });
  }

  /**
   * @param {string} peerId
   * @param {string} channel
   * @param {any} data
   */
  sendToPeer(peerId, channel, data) {
    if (!peerId.startsWith('mqtt:')) return;
    this._sendEnvelope({ mid: makeMsgId(), ch: channel, to: peerId, data });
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
          // CONNACK: body[1] === 0 means Connection Accepted
          if (pkt.body.length >= 2 && pkt.body[1] === 0) {
            ws.send(buildSubscribePacket(1, this._topic));
          } else {
            ws.close();
          }
        } else if (pkt.type === 9) {
          // SUBACK: broker is now live and subscribed!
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
          // Always emit 'online' on SUBACK so SyncEngine announces hello on each newly ready broker
          this._emitStatus('online');
        } else if (pkt.type === 3 && pkt.payload) {
          // PUBLISH
          this._handleEncryptedFrame(pkt.payload, seq);
        }
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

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
