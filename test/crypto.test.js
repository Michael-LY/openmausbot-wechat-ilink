import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  chunkText,
  decryptAes128Ecb,
  decryptWithCandidateKeys,
  detectImageInfo,
  encodeAesKeyForWire,
  encryptAes128Ecb,
  parseWeixinAesKeys,
  randomWechatUin,
  trustedIlinkBase,
  trustedMediaUrl,
} from '../src/index.js';

test('AES-128-ECB round-trip and all key wire encodings', () => {
  const key = randomBytes(16);
  const plaintext = Buffer.from('Hello WeChat iLink AES-128-ECB 中文测试 🚀', 'utf8');
  const encrypted = encryptAes128Ecb(plaintext, key);
  assert.notEqual(encrypted.toString('hex'), plaintext.toString('hex'));

  const decrypted = decryptAes128Ecb(encrypted, key);
  assert.deepEqual(decrypted, plaintext);

  // 1) 32-char hex
  const hexKey = key.toString('hex');
  assert.deepEqual(decryptWithCandidateKeys(encrypted, undefined, hexKey), plaintext);

  // 2) base64(32-char hex) — wire format sent in sendmessage
  const b64Hex = encodeAesKeyForWire(key);
  assert.deepEqual(decryptWithCandidateKeys(encrypted, b64Hex), plaintext);

  // 3) base64(16 raw bytes)
  const b64Raw = key.toString('base64');
  assert.deepEqual(decryptWithCandidateKeys(encrypted, b64Raw), plaintext);

  // Dedup check
  assert.equal(parseWeixinAesKeys(b64Hex, hexKey).length, 1);
});

test('randomWechatUin generates valid base64 uint32 strings', () => {
  const uin = randomWechatUin();
  const decoded = Buffer.from(uin, 'base64').toString('utf8');
  assert.match(decoded, /^\d+$/);
  const num = Number(decoded);
  assert.ok(num >= 0 && num <= 0xffffffff);
});

test('chunkText splits at 1800 chars and preserves UTF-16 surrogate pairs', () => {
  const prefix = 'a'.repeat(1799);
  const emoji = '🚀'; // surrogate pair (2 UTF-16 units)
  const combined = `${prefix}${emoji}tail`;
  const chunks = chunkText(combined, 1800);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], prefix);
  assert.equal(chunks[1], `${emoji}tail`);
});

test('detectImageInfo identifies PNG and JPEG signatures', () => {
  assert.equal(detectImageInfo(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))?.mediaType, 'image/png');
  assert.equal(detectImageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.mediaType, 'image/jpeg');
  assert.equal(detectImageInfo(Buffer.from('plain text')), undefined);
});

test('trustedIlinkBase & trustedMediaUrl enforce strict origin trust boundaries', () => {
  assert.equal(trustedIlinkBase('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com');
  assert.equal(trustedIlinkBase('https://sub.wechat.com'), 'https://sub.wechat.com');
  // Reject non-https official, internal IPs, userinfo, query strings
  assert.equal(trustedIlinkBase('http://ilinkai.weixin.qq.com'), undefined);
  assert.equal(trustedIlinkBase('https://169.254.169.254'), undefined);
  assert.equal(trustedIlinkBase('https://user:pass@ilinkai.weixin.qq.com'), undefined);
  assert.equal(trustedIlinkBase('https://ilinkai.weixin.qq.com?evil=1'), undefined);

  // Explicit relay origin allowed by exact origin match
  assert.equal(
    trustedIlinkBase('http://127.0.0.1:8080', ['http://127.0.0.1:8080']),
    'http://127.0.0.1:8080',
  );
  // Different port rejected
  assert.equal(trustedIlinkBase('http://127.0.0.1:9090', ['http://127.0.0.1:8080']), undefined);

  // Media URL SSRF checks
  assert.equal(trustedMediaUrl('https://novac2c.cdn.weixin.qq.com/c2c/download?x=1'), true);
  assert.equal(trustedMediaUrl('http://127.0.0.1:3000/c2c/download', ['http://127.0.0.1:3000']), true);
  assert.equal(trustedMediaUrl('http://10.0.0.1/secret', ['https://10.0.0.1']), false);
  assert.equal(trustedMediaUrl('blob:https://novac2c.cdn.weixin.qq.com/123'), false);
});
