import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_POLL_TIMEOUT_MS,
  trustedIlinkBase,
  trustedMediaUrl,
  withTrailingSlash,
} from '../config.js';
import {
  chunkText,
  decryptWithCandidateKeys,
  detectImageInfo,
  encodeAesKeyForWire,
  encryptAes128Ecb,
  md5Hex,
  parseWeixinAesKeys,
  randomWechatUin,
} from './crypto.js';

export const BOT_TYPE = '3';
export const TEXT_CHUNK_LIMIT = 1800;
export const ILINK_APP_ID = 'bot';
export const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
export const SESSION_EXPIRED_CODE = -14;
export const CONTROL_BODY_LIMIT = 4 * 1024 * 1024;
export const IMAGE_BYTE_LIMIT = 20 * 1024 * 1024;
export const FILE_BYTE_LIMIT = 50 * 1024 * 1024;
export const LOGIN_TIMEOUT_MS = 15_000;
export const MEDIA_TIMEOUT_MS = 30_000;
export const CHANNEL_VERSION = 'openmausbot-wechat-ilink';

export class IlinkError extends Error {
  constructor(message, opts = {}) {
    super(String(message), opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'IlinkError';
    this.permanent = Boolean(opts.permanent);
    this.sessionExpired = Boolean(opts.sessionExpired);
    this.timeout = Boolean(opts.timeout);
    this.afterHeaders = Boolean(opts.afterHeaders);
    this.overLimit = Boolean(opts.overLimit);
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfter = opts.retryAfter;
    this.parts = opts.parts;
    this.unknown = Boolean(opts.unknown);
  }
}

function clientHeaders() {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
  };
}

function parseRetryAfterSeconds(headers) {
  const raw = headers?.get?.('retry-after')?.trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function isAbortLike(error, deadlineSignal, callerSignal) {
  if (callerSignal?.aborted) return false;
  if (deadlineSignal?.aborted) return true;
  return (
    error?.name === 'AbortError' ||
    error?.name === 'TimeoutError' ||
    /timed?\s*out|aborted/i.test(String(error?.message ?? ''))
  );
}

function parseJsonBody(text, context) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new IlinkError(`${context} returned invalid JSON`, { cause: err });
  }
}

function isUpdatesAnswer(answer) {
  return (
    answer !== null &&
    typeof answer === 'object' &&
    (Array.isArray(answer.msgs) ||
      typeof answer.get_updates_buf === 'string' ||
      typeof answer.sync_buf === 'string')
  );
}

function addNormalizedId(ids, value) {
  if (value === undefined || value === null) return;
  const id = String(value).trim();
  if (!id || id === '0') return;
  if (!ids.includes(id)) ids.push(id);
}

function collectResponseIds(answer) {
  const ids = [];
  for (const holder of [answer, answer?.msg, answer?.data]) {
    if (!holder || typeof holder !== 'object') continue;
    for (const val of [holder.message_id, holder.msg_id, holder.msgid, holder.client_id]) {
      addNormalizedId(ids, val);
    }
    const items = Array.isArray(holder)
      ? holder
      : Array.isArray(holder.item_list)
        ? holder.item_list
        : [];
    for (const item of items) addNormalizedId(ids, item?.msg_id);
  }
  return ids;
}

async function readCappedBytes(response, limit) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try {
      await response.body?.cancel?.();
    } catch {
      // ignore cancel errors
    }
    return { overLimit: true, bytes: Buffer.alloc(0) };
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          return { overLimit: true, bytes: Buffer.alloc(0) };
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return { overLimit: false, bytes: Buffer.concat(chunks) };
  }

  if (typeof response?.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > limit) return { overLimit: true, bytes: Buffer.alloc(0) };
    return { overLimit: false, bytes: buf };
  }

  return { overLimit: false, bytes: Buffer.alloc(0) };
}

async function readCappedText(response, limit) {
  const got = await readCappedBytes(response, limit);
  if (got.overLimit) {
    throw new IlinkError(`WeChat response exceeded ${limit} byte limit`, { overLimit: true });
  }
  return got.bytes.toString('utf8');
}

function createDeadline(timeoutMs, callerSignal) {
  const deadlineController = new AbortController();
  const timer = setTimeout(() => {
    deadlineController.abort(new IlinkError('timeout', { timeout: true }));
  }, timeoutMs);
  timer.unref?.();

  const signal = callerSignal
    ? AbortSignal.any([deadlineController.signal, callerSignal])
    : deadlineController.signal;

  return {
    signal,
    deadlineSignal: deadlineController.signal,
    clear: () => clearTimeout(timer),
  };
}

/**
 * Extract normalized quote metadata from an inbound WeixinMessage.
 */
export function extractQuotedMessage(msg) {
  const ids = [];
  let text = '';
  addNormalizedId(ids, msg?.referenced_msg_id);
  for (const item of Array.isArray(msg?.item_list) ? msg.item_list : []) {
    const ref = item?.ref_msg;
    if (!ref || typeof ref !== 'object') continue;
    addNormalizedId(ids, ref.message_item?.msg_id);
    addNormalizedId(ids, ref.msg_id);
    addNormalizedId(ids, ref.referenced_msg_id);
    if (!text) text = String(ref.message_item?.text_item?.text ?? '').trim();
  }
  if (ids.length === 0 && text === '') return undefined;
  return { ids, text };
}

/**
 * Extract monotonic message timestamp (positive finite number) if present.
 */
export function extractMessageTime(msg) {
  const raw = msg?.create_time ?? msg?.timestamp;
  const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

/**
 * Normalize an inbound iLink message structure into text, voice transcripts,
 * media descriptors, quote info, deterministic messageId, and context_token.
 */
export function normalizeInboundMessage(msg, msgIndex = 0, pollCursor = '') {
  if (!msg || typeof msg !== 'object') return undefined;
  if (Number(msg.message_type) === 2) return undefined;
  const userId = String(msg.from_user_id ?? '').trim();
  if (!userId) return undefined;

  const items = Array.isArray(msg.item_list)
    ? msg.item_list.filter((item) => item && typeof item === 'object')
    : [];

  const textParts = [];
  const voiceParts = [];
  const imageItems = [];
  const fileItems = [];

  for (const item of items) {
    if (item.type === 1 && item.text_item?.text !== undefined) {
      textParts.push(String(item.text_item.text));
    } else if (item.type === 3 && item.voice_item?.text !== undefined) {
      const vt = String(item.voice_item.text);
      voiceParts.push(vt);
      textParts.push(vt);
    } else if (item.type === 2 && item.image_item?.media && typeof item.image_item.media === 'object') {
      imageItems.push({
        media: item.image_item.media,
        aeskey: item.image_item.aeskey,
      });
    } else if (item.type === 4 && item.file_item && typeof item.file_item === 'object') {
      fileItems.push({
        fileName: String(item.file_item.file_name ?? 'file'),
        media:
          item.file_item.media && typeof item.file_item.media === 'object'
            ? item.file_item.media
            : undefined,
        aeskey: item.file_item.aeskey,
      });
    }
  }

  const text = textParts.join('\n').trim();
  const explicitId = [msg.client_id, msg.message_id, msg.msg_id, msg.msgid, msg.seq].find(
    (v) => (typeof v === 'string' && v.trim() !== '') || (typeof v === 'number' && Number.isFinite(v)),
  );

  const rawFingerprint = items.map((item) => [
    item.type ?? 0,
    item.text_item?.text ?? item.voice_item?.text ?? '',
    item.image_item?.media?.encrypt_query_param ?? item.image_item?.media?.file_id ?? item.image_item?.aeskey ?? '',
    item.file_item?.file_name ?? '',
    item.file_item?.media?.encrypt_query_param ?? item.file_item?.media?.file_id ?? item.file_item?.aeskey ?? '',
  ]);

  const messageId =
    explicitId !== undefined
      ? String(explicitId)
      : `wx:${createHash('sha256')
          .update(JSON.stringify([userId, pollCursor, msgIndex, msg.create_time ?? msg.timestamp ?? '', text, rawFingerprint]))
          .digest('hex')
          .slice(0, 24)}`;

  return {
    messageId,
    userId,
    text,
    voiceTranscripts: voiceParts,
    imageItems,
    fileItems,
    contextToken: typeof msg.context_token === 'string' ? msg.context_token : '',
    timestamp: extractMessageTime(msg),
    quote: extractQuotedMessage(msg),
  };
}

/**
 * Low-level Tencent iLink Bot HTTP protocol client.
 */
export class IlinkClient {
  constructor(config, { fetchImpl = globalThis.fetch, logger = console } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.logger = logger;
  }

  #qrBase() {
    return withTrailingSlash(this.config.ilink.qrUrl || this.config.ilink.baseUrl);
  }

  #apiBase(overrideBaseUrl) {
    return withTrailingSlash(overrideBaseUrl || this.config.ilink.baseUrl);
  }

  #cdnBase() {
    return String(this.config.ilink.cdnUrl).replace(/\/+$/, '');
  }

  #trustedOrigins(connectionBaseUrl) {
    return Array.from(
      new Set([...(this.config.ilink.trustedOrigins || []), connectionBaseUrl].filter(Boolean)),
    );
  }

  async #postControl(baseUrl, token, endpoint, body, timeoutMs, { requireJson = false, signal } = {}) {
    const { signal: combinedSignal, deadlineSignal, clear } = createDeadline(timeoutMs, signal);
    let headersReceived = false;
    try {
      const response = await this.fetch(`${withTrailingSlash(baseUrl)}ilink/bot/${endpoint}`, {
        method: 'POST',
        headers: {
          ...clientHeaders(),
          'content-type': 'application/json',
          'X-WECHAT-UIN': randomWechatUin(),
          ...(token ? { authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' } : {}),
        },
        body: JSON.stringify({ ...body, base_info: { channel_version: CHANNEL_VERSION } }),
        redirect: 'error',
        signal: combinedSignal,
      });
      headersReceived = true;

      if (response.status === 429) {
        throw new IlinkError('WeChat rate limited the request', {
          status: 429,
          retryAfter: parseRetryAfterSeconds(response.headers),
        });
      }
      if (response.status === 401 || response.status === 403) {
        throw new IlinkError('WeChat refused the bot token', {
          status: response.status,
          permanent: true,
        });
      }
      if (!response.ok) {
        throw new IlinkError(`WeChat answered HTTP ${response.status}`, { status: response.status });
      }

      let text;
      try {
        text = await readCappedText(response, CONTROL_BODY_LIMIT);
      } catch (err) {
        if (err instanceof IlinkError && err.overLimit) {
          err.afterHeaders = true;
          throw err;
        }
        const timedOut = isAbortLike(err, deadlineSignal, signal);
        throw new IlinkError(timedOut ? 'timeout' : String(err?.message ?? err), {
          timeout: timedOut,
          afterHeaders: true,
          cause: err,
        });
      }

      let parsed;
      try {
        parsed = text === '' ? {} : JSON.parse(text);
      } catch {
        parsed = undefined;
      }

      const json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
      if (json?.ret === 429) {
        throw new IlinkError('WeChat rate limited the request', {
          status: 429,
          retryAfter: parseRetryAfterSeconds(response.headers),
        });
      }
      if (!json) {
        if (requireJson) {
          throw new IlinkError('WeChat returned unreadable JSON response', { status: response.status });
        }
        return {};
      }
      return json;
    } catch (err) {
      if (err instanceof IlinkError) throw err;
      if (headersReceived) throw err;
      const timedOut = isAbortLike(err, deadlineSignal, signal);
      const causeMsg = err?.cause?.code ?? err?.cause?.message;
      throw new IlinkError(timedOut ? 'timeout' : String(causeMsg ?? err?.message ?? err), {
        timeout: timedOut,
        cause: err,
      });
    } finally {
      clear();
    }
  }

  /**
   * Step 1 of QR login: obtain qrcode token & QR image URL/content.
   */
  async getBotQrCode({ signal } = {}) {
    const { signal: combinedSignal, clear } = createDeadline(LOGIN_TIMEOUT_MS, signal);
    try {
      const response = await this.fetch(`${this.#qrBase()}ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, {
        method: 'POST',
        headers: { ...clientHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ local_token_list: [] }),
        redirect: 'error',
        signal: combinedSignal,
      });
      if (!response.ok) {
        throw new IlinkError(`QR request failed with HTTP ${response.status}`, {
          status: response.status,
        });
      }
      const text = await readCappedText(response, CONTROL_BODY_LIMIT);
      const body = parseJsonBody(text, 'QR request');
      if (!body || typeof body !== 'object' || body.qrcode === undefined) {
        throw new IlinkError(body?.errmsg ?? 'WeChat did not return a QR code');
      }
      return {
        qrcode: String(body.qrcode),
        qrContent: String(body.qrcode_img_content ?? body.qrcode),
      };
    } finally {
      clear();
    }
  }

  /**
   * Step 2 of QR login: long-poll scan/confirm status and validate returned `baseurl`.
   */
  async getQrCodeStatus(qrcode, { timeoutMs = this.config.ilink.pollTimeoutMs, signal } = {}) {
    const { signal: combinedSignal, deadlineSignal, clear } = createDeadline(timeoutMs, signal);
    let headersReceived = false;
    let body;
    try {
      const response = await this.fetch(
        `${this.#qrBase()}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(String(qrcode))}`,
        {
          method: 'GET',
          headers: clientHeaders(),
          redirect: 'error',
          signal: combinedSignal,
        },
      );
      headersReceived = true;
      if (!response.ok) {
        throw new IlinkError(`QR status failed with HTTP ${response.status}`, {
          status: response.status,
        });
      }
      const text = await readCappedText(response, CONTROL_BODY_LIMIT);
      body = parseJsonBody(text, 'QR status');
    } catch (err) {
      if (!headersReceived && isAbortLike(err, deadlineSignal, signal)) {
        return { status: 'waiting' };
      }
      throw err;
    } finally {
      clear();
    }

    const rawStatus = String(body?.status ?? 'wait');
    if (rawStatus === 'expired' || rawStatus === 'invalid') return { status: 'expired' };
    if (
      rawStatus === 'scaned' ||
      rawStatus === 'scanned' ||
      rawStatus === 'scaned_but_redirect' ||
      rawStatus === 'binded_redirect'
    ) {
      return { status: 'scanned' };
    }
    if (rawStatus !== 'confirmed') return { status: 'waiting' };

    let resolvedBaseUrl = this.config.ilink.baseUrl;
    if (body.baseurl !== undefined && body.baseurl !== null && String(body.baseurl).trim() !== '') {
      const trusted = trustedIlinkBase(String(body.baseurl), this.#trustedOrigins());
      if (!trusted) {
        throw new IlinkError(`Untrusted iLink baseurl returned during login: ${String(body.baseurl)}`, {
          permanent: true,
        });
      }
      resolvedBaseUrl = trusted;
    }

    return {
      status: 'confirmed',
      credentials: {
        botToken: String(body.bot_token ?? ''),
        ilinkBotId: String(body.ilink_bot_id ?? ''),
        ilinkUserId: String(body.ilink_user_id ?? ''),
        baseUrl: resolvedBaseUrl,
      },
    };
  }

  /**
   * Step 3: activate the iLink session before calling `getupdates`.
   */
  async notifyStart({ baseUrl, token, signal } = {}) {
    const answer = await this.#postControl(
      this.#apiBase(baseUrl),
      token,
      'msg/notifystart',
      {},
      10_000,
      { signal },
    );
    const code = answer?.errcode ?? answer?.ret;
    if (code === undefined || Number(code) === 0) return answer;
    if (Number(code) === SESSION_EXPIRED_CODE) {
      throw new IlinkError('WeChat session expired (-14); scan QR code again', {
        permanent: true,
        sessionExpired: true,
        code: SESSION_EXPIRED_CODE,
      });
    }
    throw new IlinkError(`WeChat msg/notifystart failed (${answer?.errmsg ?? code})`, {
      permanent: true,
      code: Number(code),
    });
  }

  /**
   * Probe token validity with a zero-timeout `getupdates`.
   */
  async checkToken({ baseUrl, token, signal } = {}) {
    const answer = await this.#postControl(
      this.#apiBase(baseUrl),
      token,
      'getupdates',
      { get_updates_buf: '', timeout_ms: 0 },
      8_000,
      { requireJson: true, signal },
    );
    const code = answer?.ret ?? answer?.errcode;
    if (Number(code) === SESSION_EXPIRED_CODE) {
      throw new IlinkError('WeChat session expired (-14)', {
        permanent: true,
        sessionExpired: true,
        code: SESSION_EXPIRED_CODE,
      });
    }
    if (answer.ret !== undefined) {
      if (Number(answer.ret) !== 0) {
        throw new IlinkError(`WeChat answered ret=${answer.ret}`, {
          permanent: true,
          code: Number(answer.ret),
        });
      }
    } else if (!isUpdatesAnswer(answer)) {
      throw new IlinkError('WeChat returned an unreadable getupdates response');
    }
    return answer;
  }

  /**
   * Long-poll or short-poll `getupdates`.
   */
  async getUpdates({
    baseUrl,
    token,
    cursor = '',
    timeoutMs = this.config.ilink.pollTimeoutMs,
    requestTimeoutMs,
    signal,
  } = {}) {
    const deadlineMs = requestTimeoutMs ?? timeoutMs + 15_000;
    const payload = { get_updates_buf: cursor };
    if (timeoutMs === 0) payload.timeout_ms = 0;

    const answer = await this.#postControl(
      this.#apiBase(baseUrl),
      token,
      'getupdates',
      payload,
      deadlineMs,
      { requireJson: true, signal },
    );

    const code = answer?.ret ?? answer?.errcode;
    if (Number(code) === SESSION_EXPIRED_CODE) {
      throw new IlinkError('WeChat session expired (-14); scan QR code again', {
        permanent: true,
        sessionExpired: true,
        code: SESSION_EXPIRED_CODE,
      });
    }
    const errCode =
      answer.ret !== undefined && Number(answer.ret) !== 0
        ? Number(answer.ret)
        : answer.errcode !== undefined && Number(answer.errcode) !== 0
          ? Number(answer.errcode)
          : undefined;
    if (errCode !== undefined) {
      const isAuthFail = errCode === 401 || errCode === 403;
      throw new IlinkError(
        `WeChat getupdates answered ${errCode}${answer.errmsg ? ` (${answer.errmsg})` : ''}`,
        {
          permanent: isAuthFail,
          code: errCode,
        },
      );
    }
    if (answer.ret === undefined && answer.errcode === undefined && !isUpdatesAnswer(answer)) {
      throw new IlinkError('WeChat getupdates returned an unreadable response');
    }
    if (!Array.isArray(answer.msgs)) {
      throw new IlinkError('WeChat getupdates returned a malformed message list');
    }

    const nextCursor = [answer.get_updates_buf, answer.sync_buf].find(
      (v) => typeof v === 'string' && v.trim() !== '',
    );

    return {
      msgs: answer.msgs,
      nextCursor,
      raw: answer,
    };
  }

  /**
   * Send text to a paired WeChat user, chunking at 1800 characters and preserving chunk IDs.
   */
  async sendText({ baseUrl, token, toUserId, text, contextToken, signal } = {}) {
    const chunks = chunkText(String(text ?? ''), TEXT_CHUNK_LIMIT);
    const ids = [];
    const parts = [];
    let lastClientId = '';

    for (const chunk of chunks) {
      const clientId = `omb-${randomBytes(8).toString('hex')}`;
      let answer;
      try {
        answer = await this.#postControl(
          this.#apiBase(baseUrl),
          token,
          'sendmessage',
          {
            msg: {
              from_user_id: '',
              to_user_id: String(toUserId),
              client_id: clientId,
              message_type: 2,
              message_state: 2,
              item_list: [{ type: 1, text_item: { text: chunk } }],
              ...(contextToken ? { context_token: contextToken } : {}),
            },
          },
          this.config.ilink.pollTimeoutMs,
          { signal },
        );
      } catch (err) {
        if (err instanceof IlinkError) {
          if (err.timeout || err.afterHeaders || err.overLimit) err.unknown = true;
          if (parts.length > 0 && !err.parts) err.parts = parts;
        }
        throw err;
      }

      const code = answer?.ret ?? answer?.errcode;
      if (code !== undefined && Number(code) !== 0) {
        throw new IlinkError(`WeChat refused the message (${answer?.errmsg ?? code})`, {
          permanent: true,
          code: Number(code),
          parts,
        });
      }

      lastClientId = clientId;
      addNormalizedId(ids, clientId);
      const partIds = [clientId];
      for (const id of collectResponseIds(answer)) {
        addNormalizedId(ids, id);
        addNormalizedId(partIds, id);
      }
      parts.push({ ids: partIds, text: chunk });
    }

    return { messageId: lastClientId, ids, parts };
  }

  /**
   * Send an encrypted image or file via Tencent C2C CDN + `sendmessage`.
   */
  async sendMedia({ baseUrl, token, toUserId, bytes, kind = 'auto', fileName = 'file.bin', contextToken, signal } = {}) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buf.byteLength === 0) {
      throw new IlinkError('Cannot send empty media buffer', { permanent: true });
    }

    const detectedImage = detectImageInfo(buf);
    const resolvedKind = kind === 'auto' ? (detectedImage ? 'image' : 'file') : kind;
    const limit = resolvedKind === 'image' ? IMAGE_BYTE_LIMIT : FILE_BYTE_LIMIT;
    if (buf.byteLength > limit) {
      throw new IlinkError(`Media exceeds WeChat ${limit} byte limit`, { permanent: true });
    }

    const fileKey = randomBytes(16).toString('hex');
    const aesKey = randomBytes(16);
    const paddedSize = Math.ceil((buf.byteLength + 1) / 16) * 16;

    const uploadResp = await this.#postControl(
      this.#apiBase(baseUrl),
      token,
      'getuploadurl',
      {
        filekey: fileKey,
        media_type: resolvedKind === 'image' ? 1 : 3,
        to_user_id: String(toUserId),
        rawsize: buf.byteLength,
        rawfilemd5: md5Hex(buf),
        filesize: paddedSize,
        no_need_thumb: true,
        aeskey: aesKey.toString('hex'),
      },
      MEDIA_TIMEOUT_MS,
      { signal },
    );

    const upCode = uploadResp?.ret ?? uploadResp?.errcode;
    if (upCode !== undefined && Number(upCode) !== 0) {
      throw new IlinkError(`WeChat refused upload URL (${uploadResp?.errmsg ?? upCode})`, {
        permanent: true,
        code: Number(upCode),
      });
    }

    const full = String(uploadResp?.upload_full_url ?? '').trim();
    const param = String(uploadResp?.upload_param ?? '').trim();
    let uploadUrl;
    try {
      if (full) {
        uploadUrl = new URL(full);
      } else if (param) {
        uploadUrl = new URL(`${this.#cdnBase()}/upload`);
        uploadUrl.searchParams.set('encrypted_query_param', param);
        uploadUrl.searchParams.set('filekey', fileKey);
      } else {
        throw new IlinkError('WeChat returned no upload URL', { permanent: true });
      }
    } catch (err) {
      if (err instanceof IlinkError) throw err;
      throw new IlinkError('WeChat returned an invalid upload URL', { permanent: true, cause: err });
    }

    if (!trustedMediaUrl(uploadUrl, this.#trustedOrigins(baseUrl))) {
      throw new IlinkError(`Untrusted media upload host rejected: ${uploadUrl.hostname}`, {
        permanent: true,
      });
    }

    const encrypted = encryptAes128Ecb(buf, aesKey);
    const { signal: uploadSignal, clear: clearUploadTimer } = createDeadline(MEDIA_TIMEOUT_MS, signal);
    let downloadParam;
    try {
      const upRes = await this.fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(encrypted.byteLength),
        },
        body: encrypted,
        redirect: 'error',
        signal: uploadSignal,
      });
      if (!upRes.ok) {
        throw new IlinkError(`WeChat CDN upload failed (HTTP ${upRes.status})`, {
          status: upRes.status,
          retryAfter: upRes.status === 429 ? parseRetryAfterSeconds(upRes.headers) : undefined,
          permanent: upRes.status >= 400 && upRes.status < 500 && upRes.status !== 429,
        });
      }
      downloadParam = upRes.headers.get('x-encrypted-param');
    } finally {
      clearUploadTimer();
    }

    if (!downloadParam) {
      throw new IlinkError('WeChat CDN upload did not return x-encrypted-param', { permanent: true });
    }

    const clientId = `omb-${randomBytes(8).toString('hex')}`;
    const mediaDescriptor = {
      encrypt_query_param: downloadParam,
      aes_key: encodeAesKeyForWire(aesKey),
      encrypt_type: 1,
    };

    const item =
      resolvedKind === 'image'
        ? {
            type: 2,
            image_item: {
              media: mediaDescriptor,
              mid_size: encrypted.byteLength,
            },
          }
        : {
            type: 4,
            file_item: {
              media: mediaDescriptor,
              file_name: fileName,
              len: String(buf.byteLength),
            },
          };

    const answer = await this.#postControl(
      this.#apiBase(baseUrl),
      token,
      'sendmessage',
      {
        msg: {
          from_user_id: '',
          to_user_id: String(toUserId),
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          item_list: [item],
          ...(contextToken ? { context_token: contextToken } : {}),
        },
      },
      this.config.ilink.pollTimeoutMs,
      { signal },
    );

    const sendCode = answer?.ret ?? answer?.errcode;
    if (sendCode !== undefined && Number(sendCode) !== 0) {
      throw new IlinkError(`WeChat refused the media message (${answer?.errmsg ?? sendCode})`, {
        permanent: true,
        code: Number(sendCode),
      });
    }

    const ids = [clientId, ...collectResponseIds(answer)];
    return { messageId: clientId, ids: Array.from(new Set(ids)), kind: resolvedKind, byteLength: buf.byteLength };
  }

  /**
   * Fetch typing ticket and send typing status (`1` = typing, `2` = cancel) to WeChat.
   */
  async sendTyping({ baseUrl, token, userId, contextToken, status = 1, signal } = {}) {
    try {
      const cfg = await this.#postControl(
        this.#apiBase(baseUrl),
        token,
        'getconfig',
        {
          ilink_user_id: String(userId),
          ...(contextToken ? { context_token: contextToken } : {}),
        },
        8_000,
        { signal },
      );
      const ticket = String(cfg?.typing_ticket ?? '');
      if (!ticket) return false;
      await this.#postControl(
        this.#apiBase(baseUrl),
        token,
        'sendtyping',
        { ilink_user_id: String(userId), typing_ticket: ticket, status },
        8_000,
        { signal },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Download and decrypt an inbound image or file from Tencent C2C CDN.
   */
  async downloadMedia({ media, fallbackHex, limit = FILE_BYTE_LIMIT, baseUrl, signal } = {}) {
    if (!media || typeof media !== 'object') return undefined;
    let urlStr = String(media.full_url ?? media.url ?? '').trim();
    const encryptedCdn = urlStr === '' && Boolean(media.encrypt_query_param);
    if (encryptedCdn) {
      urlStr = `${this.#cdnBase()}/download?encrypted_query_param=${encodeURIComponent(String(media.encrypt_query_param))}`;
    }
    if (!urlStr) return undefined;

    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch {
      return undefined;
    }

    if (!trustedMediaUrl(parsedUrl, this.#trustedOrigins(baseUrl))) {
      this.logger?.warn?.(`[ilink] Rejected untrusted media download host: ${parsedUrl.hostname}`);
      return undefined;
    }

    const keySpecified =
      (typeof media.aes_key === 'string' && media.aes_key.trim() !== '') ||
      (typeof fallbackHex === 'string' && fallbackHex.trim() !== '');
    const keys = parseWeixinAesKeys(media.aes_key, fallbackHex);
    if ((encryptedCdn || keySpecified) && keys.length === 0) {
      this.logger?.warn?.('[ilink] Inbound encrypted media missing valid AES key; skipped');
      return undefined;
    }

    const { signal: combinedSignal, clear } = createDeadline(MEDIA_TIMEOUT_MS, signal);
    let result;
    try {
      const response = await this.fetch(parsedUrl, {
        method: 'GET',
        redirect: 'error',
        signal: combinedSignal,
      });
      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) {
          throw new IlinkError(`WeChat media download failed (HTTP ${response.status})`, {
            status: response.status,
          });
        }
        return undefined;
      }
      result = await readCappedBytes(response, limit);
    } catch (err) {
      if (err instanceof IlinkError) throw err;
      if (/redirect/i.test(String(err?.cause?.message ?? err?.message ?? ''))) {
        throw new IlinkError('Media download redirect refused', { permanent: true, cause: err });
      }
      throw new IlinkError(`WeChat media download failed: ${err?.message ?? err}`, { cause: err });
    } finally {
      clear();
    }

    if (!result || result.overLimit || result.bytes.length === 0) return undefined;
    if (keys.length === 0) return result.bytes;
    return decryptWithCandidateKeys(result.bytes, media.aes_key, fallbackHex);
  }
}
