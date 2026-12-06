/**
 * Zero-dependency End-to-End Encryption (AES-GCM 256-bit) and room topic hashing
 * built on the browser's native Web Crypto API (crypto.subtle).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Convert bytes to lowercase hex.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Deterministic non-cryptographic fallback hash when crypto.subtle is unavailable
 * (e.g., plain HTTP on a non-localhost LAN IP).
 * @param {string} str
 * @returns {string}
 */
function fallbackHash(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).repeat(2);
}

/**
 * Derive an opaque broker topic hash and a 256-bit AES-GCM key from a room ID.
 * Public brokers only see the hashed topic, never the human-readable room name.
 *
 * @param {string} roomId
 * @returns {Promise<{ topicHash: string, key: CryptoKey | null }>}
 */
export async function deriveRoomCrypto(roomId) {
  const subtle = typeof crypto !== 'undefined' ? crypto.subtle : null;
  if (!subtle) {
    return {
      topicHash: fallbackHash(`nanoboard:topic:v1:${roomId}`),
      key: null,
    };
  }

  const topicDigest = await subtle.digest(
    'SHA-256',
    textEncoder.encode(`nanoboard:topic:v1:${roomId}`)
  );
  const topicHash = toHex(new Uint8Array(topicDigest)).slice(0, 32);

  const keyDigest = await subtle.digest(
    'SHA-256',
    textEncoder.encode(`nanoboard:key:v1:${roomId}`)
  );
  const key = await subtle.importKey(
    'raw',
    keyDigest,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return { topicHash, key };
}

/**
 * Encrypt a JSON-serializable object into a binary frame:
 * - Version 1 (encrypted): [1, ...12-byte IV, ...AES-GCM ciphertext+tag]
 * - Version 0 (plaintext fallback when subtle unavailable): [0, ...UTF-8 JSON]
 *
 * @param {CryptoKey | null} key
 * @param {any} payload
 * @returns {Promise<Uint8Array>}
 */
export async function encryptPayload(key, payload) {
  const plain = textEncoder.encode(JSON.stringify(payload));
  if (!key || typeof crypto === 'undefined' || !crypto.subtle) {
    const out = new Uint8Array(1 + plain.length);
    out[0] = 0;
    out.set(plain, 1);
    return out;
  }

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  const cipher = new Uint8Array(cipherBuf);

  const out = new Uint8Array(1 + 12 + cipher.length);
  out[0] = 1;
  out.set(iv, 1);
  out.set(cipher, 13);
  return out;
}

/**
 * Decrypt a binary frame produced by `encryptPayload`.
 * Returns `null` if tampered, wrong key, or malformed.
 *
 * @param {CryptoKey | null} key
 * @param {Uint8Array} bytes
 * @returns {Promise<any | null>}
 */
export async function decryptPayload(key, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return null;
  const version = bytes[0];

  if (version === 0) {
    if (key) return null; // Reject unencrypted frames when E2EE is active
    try {
      return JSON.parse(textDecoder.decode(bytes.subarray(1)));
    } catch {
      return null;
    }
  }

  if (version === 1) {
    if (!key || bytes.length < 14 || typeof crypto === 'undefined' || !crypto.subtle) {
      return null;
    }
    try {
      const iv = bytes.subarray(1, 13);
      const cipher = bytes.subarray(13);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
      return JSON.parse(textDecoder.decode(new Uint8Array(plainBuf)));
    } catch {
      return null;
    }
  }

  return null;
}
