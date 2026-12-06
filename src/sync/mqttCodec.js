/**
 * Pure, zero-dependency MQTT 3.1.1 binary packet encoder and streaming parser.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
