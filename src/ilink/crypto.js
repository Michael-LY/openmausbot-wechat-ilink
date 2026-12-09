import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_32_RE = /^[0-9a-f]{32}$/i;

/**
 * Generate a per-request X-WECHAT-UIN header (Base64 of a random unsigned 32-bit decimal integer).
 */
export function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf8').toString('base64');
}

/**
 * Compute MD5 hex digest of a buffer.
 */
export function md5Hex(bytes) {
  return createHash('md5').update(bytes).digest('hex');
}

/**
 * Encrypt bytes with AES-128-ECB (PKCS#7 padding) as required by Tencent C2C CDN.
 */
export function encryptAes128Ecb(bytes, aesKey) {
  if (!Buffer.isBuffer(aesKey) || aesKey.length !== 16) {
    throw new Error('AES-128-ECB key must be a 16-byte Buffer');
  }
  const cipher = createCipheriv('aes-128-ecb', aesKey, null);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}

/**
 * Decrypt bytes encrypted with AES-128-ECB (PKCS#7 padding).
 */
export function decryptAes128Ecb(bytes, aesKey) {
  if (!Buffer.isBuffer(aesKey) || aesKey.length !== 16) {
    throw new Error('AES-128-ECB key must be a 16-byte Buffer');
  }
  const decipher = createDecipheriv('aes-128-ecb', aesKey, null);
  return Buffer.concat([decipher.update(bytes), decipher.final()]);
}

/**
 * Encode a 16-byte AES key into the base64(hex) wire format expected by iLink sendmessage.
 */
export function encodeAesKeyForWire(aesKey) {
  return Buffer.from(aesKey.toString('hex'), 'utf8').toString('base64');
}

/**
 * Parse candidate AES-128 keys from iLink media descriptors:
 * accepts 32-char hex, base64 of 16 raw bytes, or base64 of 32-char hex.
 */
export function parseWeixinAesKeys(rawKey, fallbackHex) {
  const keys = [];
  const seen = new Set();

  const pushKey = (buf) => {
    const id = buf.toString('hex');
    if (seen.has(id)) return;
    seen.add(id);
    keys.push(buf);
  };

  for (const candidate of [rawKey, fallbackHex]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;

    if (HEX_32_RE.test(trimmed)) {
      pushKey(Buffer.from(trimmed, 'hex'));
      continue;
    }

    if (trimmed.length % 4 !== 0 || !STRICT_BASE64_RE.test(trimmed)) continue;
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 16) {
      pushKey(decoded);
      continue;
    }

    const asText = decoded.toString('utf8').trim();
    if (HEX_32_RE.test(asText)) {
      pushKey(Buffer.from(asText, 'hex'));
    }
  }

  return keys;
}

/**
 * Try decrypting media bytes with any candidate AES key parsed from the descriptor.
 */
export function decryptWithCandidateKeys(encryptedBytes, rawKey, fallbackHex) {
  const keys = parseWeixinAesKeys(rawKey, fallbackHex);
  for (const key of keys) {
    try {
      return decryptAes128Ecb(encryptedBytes, key);
    } catch {
      // Try next candidate key encoding
    }
  }
  return undefined;
}

/**
 * Split long text into chunks up to `limit` UTF-16 code units (default 1800),
 * preferring newline/space boundaries and avoiding splitting UTF-16 surrogate pairs.
 */
export function chunkText(text, limit = 1800) {
  const chunks = [];
  let rest = String(text ?? '');
  if (rest === '') return [''];

  while (rest !== '') {
    if (rest.length <= limit) {
      chunks.push(rest);
      break;
    }
    let at = limit;
    const newline = rest.lastIndexOf('\n', at);
    if (newline > limit / 2) {
      at = newline;
    } else {
      const space = rest.lastIndexOf(' ', at);
      if (space > limit / 2) at = space;
    }

    const prevUnit = rest.charCodeAt(at - 1);
    if (at > 1 && prevUnit >= 0xd800 && prevUnit <= 0xdbff) {
      at -= 1;
    }

    chunks.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\s+/, '');
  }
  return chunks;
}

/**
 * Detect common image MIME types and extensions from magic bytes.
 */
export function detectImageInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return undefined;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mediaType: 'image/png', ext: 'png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mediaType: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { mediaType: 'image/gif', ext: 'gif' };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mediaType: 'image/webp', ext: 'webp' };
  }
  return undefined;
}
