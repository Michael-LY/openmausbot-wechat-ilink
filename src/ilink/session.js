import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import {
  FILE_BYTE_LIMIT,
  IMAGE_BYTE_LIMIT,
  IlinkClient,
  IlinkError,
  extractMessageTime,
  normalizeInboundMessage,
} from './client.js';
import { detectImageInfo } from './crypto.js';

const LOGIN_TTL_MS = 5 * 60_000;
const START_RETRY_DELAYS_MS = [250, 1_000, 3_000];
const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

function retryDelayForAttempt(attempt) {
  return DEFAULT_RETRY_DELAYS_MS[Math.min(attempt, DEFAULT_RETRY_DELAYS_MS.length - 1)];
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * High-level WeChat iLink session manager:
 * - QR login lifecycle (start, PNG/ASCII rendering, wait/status polling, credential persistence)
 * - Authenticated send / single-shot poll / status / logout
 * - Continuous `runPollingLoop` with `msg/notifystart`, `-14` session expiry detection,
 *   atomic cursor + monotonic `context_token` persistence, and media download/decryption.
 */
export class IlinkSessionManager {
  constructor({ config, store, client, logger = console }) {
    this.config = config;
    this.store = store;
    this.client = client || new IlinkClient(config, { logger });
    this.logger = logger;
    this.pendingLogins = new Map();
    this.liveTokens = { ...(store.state.contextTokens || {}) };
    this.liveTokenTimes = { ...(store.state.contextTokenTimes || {}) };
    this.deliveredTimes = { ...(store.state.contextTokenTimes || {}) };
    this.deliveredMsgIds = new Set();
  }

  #syncLiveFromStore() {
    this.store.reload();
    const persisted = this.store.state.contextTokens || {};
    const persistedTimes = this.store.state.contextTokenTimes || {};
    for (const [uid, tok] of Object.entries(persisted)) {
      if (!this.liveTokens[uid]) this.liveTokens[uid] = tok;
    }
    for (const [uid, t] of Object.entries(persistedTimes)) {
      if (this.liveTokenTimes[uid] === undefined || t > this.liveTokenTimes[uid]) {
        this.liveTokenTimes[uid] = t;
      }
      if (this.deliveredTimes[uid] === undefined || t > this.deliveredTimes[uid]) {
        this.deliveredTimes[uid] = t;
      }
    }
  }

  #requireCredentials() {
    this.store.reload();
    const creds = this.store.getCredentials();
    if (!creds?.botToken) {
      throw new IlinkError('WeChat iLink is not logged in. Run login first.', { permanent: true });
    }
    return creds;
  }

  #resolveContextToken(userId, overrideToken) {
    if (overrideToken && String(overrideToken).trim() !== '') return String(overrideToken).trim();
    this.#syncLiveFromStore();
    return this.liveTokens[userId] || this.store.getContextToken(userId);
  }

  #publishLiveToken(userId, token, time, alreadyDelivered) {
    if (typeof token !== 'string' || token === '') return false;
    if (alreadyDelivered) return false;
    const prevTime = this.liveTokenTimes[userId];
    if (time !== undefined && prevTime !== undefined && time <= prevTime) {
      return false;
    }
    this.liveTokens[userId] = token;
    const effectiveTime = time ?? this.deliveredTimes[userId];
    if (effectiveTime !== undefined) {
      this.liveTokenTimes[userId] =
        prevTime !== undefined ? Math.max(prevTime, effectiveTime) : effectiveTime;
    }
    return true;
  }

  #noteDeliveredMsg(id) {
    this.deliveredMsgIds.add(id);
    if (this.deliveredMsgIds.size > 1000) {
      this.deliveredMsgIds.delete(this.deliveredMsgIds.values().next().value);
    }
  }

  /**
   * Start a QR code login flow and render a local PNG + ASCII preview.
   */
  async startLogin({ signal } = {}) {
    const now = Date.now();
    for (const [id, entry] of this.pendingLogins) {
      if (entry.expiresAt < now) this.pendingLogins.delete(id);
    }

    const { qrcode, qrContent } = await this.client.getBotQrCode({ signal });
    const loginId = `wx_${randomBytes(8).toString('hex')}`;
    const expiresAt = now + LOGIN_TTL_MS;
    this.pendingLogins.set(loginId, { qrcode, qrContent, expiresAt });

    let qrImagePath = null;
    try {
      const pngBuffer = await QRCode.toBuffer(qrContent, { type: 'png', margin: 2, width: 320 });
      qrImagePath = this.store.saveQrImage(loginId, pngBuffer);
    } catch {
      qrImagePath = null;
    }

    let qrAscii = null;
    try {
      qrAscii = await QRCode.toString(qrContent, { type: 'terminal', small: true });
    } catch {
      qrAscii = null;
    }

    return {
      loginId,
      qrContent,
      qrImagePath,
      qrAscii,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Check or wait once for a pending QR login session; persists credentials on confirmation.
   */
  async checkLoginStatus(loginId, { timeoutMs = this.config.ilink.pollTimeoutMs, activateSession = true, signal } = {}) {
    const id = String(loginId || '');
    const held = this.pendingLogins.get(id);
    if (!held) return { status: 'expired' };
    if (held.expiresAt < Date.now()) {
      this.pendingLogins.delete(id);
      return { status: 'expired' };
    }

    const result = await this.client.getQrCodeStatus(held.qrcode, { timeoutMs, signal });
    if (this.pendingLogins.get(id) !== held) return { status: 'expired' };

    if (result.status === 'expired') {
      this.pendingLogins.delete(id);
      return { status: 'expired' };
    }
    if (result.status !== 'confirmed') {
      return { status: result.status };
    }

    this.pendingLogins.delete(id);
    const saved = this.store.setCredentials(result.credentials);
    if (activateSession) {
      await this.client.notifyStart({
        baseUrl: saved.baseUrl,
        token: saved.botToken,
        signal,
      });
    }
    return {
      status: 'confirmed',
      account: {
        ilinkBotId: saved.ilinkBotId,
        ilinkUserId: saved.ilinkUserId,
        baseUrl: saved.baseUrl,
      },
    };
  }

  /**
   * Verify saved credentials against `getupdates(timeout_ms: 0)` and return connection summary.
   */
  async getConnectionStatus({ verifyRemote = false, signal } = {}) {
    this.store.reload();
    const summary = this.store.getPublicStatus();
    if (!verifyRemote || !summary.loggedIn) {
      return { ...summary, remoteVerified: false, knownUsers: this.store.listKnownUsers() };
    }
    const creds = this.#requireCredentials();
    try {
      await this.client.checkToken({ baseUrl: creds.baseUrl, token: creds.botToken, signal });
      return {
        ...summary,
        remoteVerified: true,
        remoteHealthy: true,
        knownUsers: this.store.listKnownUsers(),
      };
    } catch (err) {
      return {
        ...summary,
        remoteVerified: true,
        remoteHealthy: false,
        remoteError: err?.message ?? String(err),
        sessionExpired: Boolean(err?.sessionExpired),
        knownUsers: this.store.listKnownUsers(),
      };
    }
  }

  /**
   * Send text to a WeChat user using stored/override context_token.
   */
  async sendText({ toUserId, text, contextToken, signal } = {}) {
    const creds = this.#requireCredentials();
    const target = String(toUserId || creds.ilinkUserId || '').trim();
    if (!target) {
      throw new IlinkError('Missing toUserId and no default ilinkUserId is saved.', { permanent: true });
    }
    const resolvedCtx = this.#resolveContextToken(target, contextToken);
    if (!resolvedCtx) {
      throw new IlinkError(
        `No context_token cached for user "${target}". The user must send a message to the bot first.`,
        { permanent: true },
      );
    }

    const res = await this.client.sendText({
      baseUrl: creds.baseUrl,
      token: creds.botToken,
      toUserId: target,
      text,
      contextToken: resolvedCtx,
      signal,
    });
    this.store.recordSent({ ids: res.ids, toUserId: target, text });
    return { toUserId: target, ...res };
  }

  /**
   * Send an image or file buffer to a WeChat user.
   */
  async sendMedia({ toUserId, bytes, kind = 'auto', fileName = 'file.bin', contextToken, signal } = {}) {
    const creds = this.#requireCredentials();
    const target = String(toUserId || creds.ilinkUserId || '').trim();
    if (!target) {
      throw new IlinkError('Missing toUserId and no default ilinkUserId is saved.', { permanent: true });
    }
    const resolvedCtx = this.#resolveContextToken(target, contextToken);
    if (!resolvedCtx) {
      throw new IlinkError(
        `No context_token cached for user "${target}". The user must send a message to the bot first.`,
        { permanent: true },
      );
    }

    const res = await this.client.sendMedia({
      baseUrl: creds.baseUrl,
      token: creds.botToken,
      toUserId: target,
      bytes,
      kind,
      fileName,
      contextToken: resolvedCtx,
      signal,
    });
    this.store.recordSent({ ids: res.ids, toUserId: target, text: `[${res.kind}: ${fileName}]` });
    return { toUserId: target, ...res };
  }

  async sendTyping({ toUserId, status = 1, signal } = {}) {
    const creds = this.#requireCredentials();
    const target = String(toUserId || creds.ilinkUserId || '').trim();
    if (!target) return false;
    return this.client.sendTyping({
      baseUrl: creds.baseUrl,
      token: creds.botToken,
      userId: target,
      contextToken: this.#resolveContextToken(target),
      status,
      signal,
    });
  }

  /**
   * Process one batch of raw iLink messages: download/decrypt media if requested,
   * resolve local quote context, invoke `onMessage`, and atomically persist tokens + cursor.
   */
  async processBatch(msgs, nextCursor, { downloadMedia = true, baseUrl, onMessage, signal } = {}) {
    const pollCursor = this.store.getCursor();
    const tokenContributions = [];
    const normalizedMessages = [];

    for (let idx = 0; idx < msgs.length; idx += 1) {
      if (signal?.aborted) break;
      const raw = msgs[idx];
      const msg = normalizeInboundMessage(raw, idx, pollCursor);
      if (!msg) continue;

      const downloadedImages = [];
      const downloadedFiles = [];

      if (downloadMedia) {
        for (const img of msg.imageItems) {
          const bytes = await this.client.downloadMedia({
            media: img.media,
            fallbackHex: img.aeskey,
            limit: IMAGE_BYTE_LIMIT,
            baseUrl,
            signal,
          });
          if (bytes && bytes.length > 0) {
            const info = detectImageInfo(bytes);
            const fileName = info ? `image.${info.ext}` : 'image.bin';
            const savedPath = this.store.saveDownload(fileName, bytes);
            downloadedImages.push({
              mediaType: info?.mediaType || 'application/octet-stream',
              byteLength: bytes.length,
              savedPath,
            });
          }
        }

        for (const f of msg.fileItems) {
          if (!f.media) continue;
          const bytes = await this.client.downloadMedia({
            media: f.media,
            fallbackHex: f.aeskey,
            limit: FILE_BYTE_LIMIT,
            baseUrl,
            signal,
          });
          if (bytes && bytes.length > 0) {
            const savedPath = this.store.saveDownload(f.fileName, bytes);
            downloadedFiles.push({
              fileName: f.fileName,
              byteLength: bytes.length,
              savedPath,
            });
          }
        }
      }

      let quoteText = msg.quote?.text || '';
      if (msg.quote && !quoteText) {
        const matched = this.store.findSentByIds(msg.quote.ids);
        if (matched?.text) quoteText = matched.text;
      }

      const enriched = {
        messageId: msg.messageId,
        userId: msg.userId,
        text: msg.text,
        voiceTranscripts: msg.voiceTranscripts,
        images: downloadedImages,
        files: downloadedFiles,
        quote: msg.quote ? { ids: msg.quote.ids, text: quoteText } : undefined,
        timestamp: msg.timestamp ?? extractMessageTime(raw),
      };

      const alreadyDelivered = this.deliveredMsgIds.has(msg.messageId);
      const advanced = this.#publishLiveToken(
        msg.userId,
        msg.contextToken,
        msg.timestamp,
        alreadyDelivered,
      );

      if (typeof onMessage === 'function') {
        await onMessage(enriched);
      }

      this.#noteDeliveredMsg(msg.messageId);
      if (msg.timestamp !== undefined) {
        this.deliveredTimes[msg.userId] =
          this.deliveredTimes[msg.userId] !== undefined
            ? Math.max(this.deliveredTimes[msg.userId], msg.timestamp)
            : msg.timestamp;
      }

      if (msg.contextToken) {
        const contributionTime = msg.timestamp ?? this.deliveredTimes[msg.userId];
        if (advanced || this.liveTokens[msg.userId] === msg.contextToken) {
          tokenContributions.push({
            userId: msg.userId,
            token: msg.contextToken,
            time: contributionTime,
          });
        }
      }

      normalizedMessages.push(enriched);
    }

    // Merge per-user newest monotonic contribution within the batch
    const merged = new Map();
    for (const c of tokenContributions) {
      const prev = merged.get(c.userId);
      if (
        !prev ||
        c.time === undefined ||
        prev.time === undefined ||
        c.time >= prev.time
      ) {
        const time =
          c.time === undefined
            ? prev?.time
            : prev?.time !== undefined
              ? Math.max(prev.time, c.time)
              : c.time;
        merged.set(c.userId, { ...c, time });
      }
    }

    this.store.commitBatch({
      cursor: nextCursor,
      tokenEntries: Array.from(merged.values()),
    });

    return normalizedMessages;
  }

  /**
   * Perform a single short/bounded `getupdates` poll (ideal for MCP tool `wechat_poll_updates`).
   */
  async pollOnce({ timeoutMs = 2_000, downloadMedia = true, activateIfNeeded = true, signal } = {}) {
    const creds = this.#requireCredentials();
    const requestTimeoutMs = Math.max(timeoutMs + 5_000, 8_000);
    try {
      const { msgs, nextCursor } = await this.client.getUpdates({
        baseUrl: creds.baseUrl,
        token: creds.botToken,
        cursor: this.store.getCursor(),
        timeoutMs,
        requestTimeoutMs,
        signal,
      });
      const messages = await this.processBatch(msgs, nextCursor, {
        downloadMedia,
        baseUrl: creds.baseUrl,
        signal,
      });
      return { messages, cursorUpdated: Boolean(nextCursor) };
    } catch (err) {
      if (err?.sessionExpired && activateIfNeeded) {
        // Attempt msg/notifystart once in case session just needed activation
        await this.client.notifyStart({ baseUrl: creds.baseUrl, token: creds.botToken, signal });
        const { msgs, nextCursor } = await this.client.getUpdates({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          cursor: this.store.getCursor(),
          timeoutMs,
          requestTimeoutMs,
          signal,
        });
        const messages = await this.processBatch(msgs, nextCursor, {
          downloadMedia,
          baseUrl: creds.baseUrl,
          signal,
        });
        return { messages, cursorUpdated: Boolean(nextCursor), sessionReactivated: true };
      }
      throw err;
    }
  }

  /**
   * Activate iLink session with `msg/notifystart` (retrying transient failures)
   * and run the continuous long-polling loop until `signal` aborts or a permanent failure occurs.
   */
  async runPollingLoop({
    onMessage,
    onStatus = () => {},
    downloadMedia = true,
    startRetryDelaysMs = START_RETRY_DELAYS_MS,
    pollRetryMs,
    signal,
  } = {}) {
    const creds = this.#requireCredentials();
    onStatus({ state: 'connecting' });

    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) return;
      try {
        await this.client.notifyStart({ baseUrl: creds.baseUrl, token: creds.botToken, signal });
        break;
      } catch (err) {
        if (signal?.aborted) return;
        if (err?.permanent) {
          onStatus({ state: 'error', error: err.message, sessionExpired: Boolean(err.sessionExpired) });
          throw err;
        }
        const delay =
          attempt < startRetryDelaysMs.length
            ? startRetryDelaysMs[attempt]
            : retryDelayForAttempt(attempt);
        await sleep(delay, signal);
      }
    }

    let pollAttempt = 0;
    const nextWait = () =>
      Number.isFinite(pollRetryMs) && pollRetryMs >= 0
        ? pollRetryMs
        : retryDelayForAttempt(pollAttempt++);

    while (!signal?.aborted) {
      const startedAt = Date.now();
      let batch;
      try {
        batch = await this.client.getUpdates({
          baseUrl: creds.baseUrl,
          token: creds.botToken,
          cursor: this.store.getCursor(),
          timeoutMs: this.config.ilink.pollTimeoutMs,
          signal,
        });
      } catch (err) {
        if (signal?.aborted) return;
        if (
          err?.timeout &&
          !err?.afterHeaders &&
          Date.now() - startedAt >= this.config.ilink.pollTimeoutMs / 2
        ) {
          pollAttempt = 0;
          continue;
        }
        if (err?.permanent) {
          onStatus({ state: 'error', error: err.message, sessionExpired: Boolean(err.sessionExpired) });
          throw err;
        }
        onStatus({ state: 'connecting', error: err.message });
        const wait = Number.isFinite(err?.retryAfter) ? err.retryAfter * 1000 : nextWait();
        await sleep(wait, signal);
        continue;
      }

      onStatus({ state: 'ready' });

      try {
        await this.processBatch(batch.msgs, batch.nextCursor, {
          downloadMedia,
          baseUrl: creds.baseUrl,
          onMessage,
          signal,
        });
        pollAttempt = 0;
      } catch (err) {
        if (signal?.aborted) return;
        onStatus({ state: 'connecting', error: err?.message ?? String(err) });
        await sleep(nextWait(), signal);
      }
    }
  }

  logout() {
    this.pendingLogins.clear();
    this.liveTokens = {};
    this.liveTokenTimes = {};
    this.deliveredTimes = {};
    this.deliveredMsgIds.clear();
    this.store.clearCredentials();
    return { loggedOut: true };
  }
}
