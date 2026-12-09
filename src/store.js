import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecret } from './config.js';

export const MAX_CONTEXT_TOKENS = 500;
export const MAX_RECENT_SENT = 20;

const DEFAULT_STATE = () => ({
  version: 1,
  credentials: null,
  cursor: '',
  contextTokens: {},
  contextTokenTimes: {},
  threadMap: {},
  recentSent: [],
});

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // chmod may be a no-op on Windows
  }
}

function writeAtomicPrivateJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // chmod may be a no-op on Windows
  }
}

function mapsEqual(a, b) {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}

/**
 * Sanitize an untrusted filename so saved downloads cannot traverse outside the download directory.
 */
export function sanitizeFileName(name, fallback = 'file.bin') {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, 180);
}

/**
 * Durable local state store for iLink credentials, sync cursor, monotonic context_tokens,
 * OpenMausBot Bot API thread mappings, and recent sent message IDs (for quote resolution).
 */
export class StateStore {
  constructor(stateDir) {
    this.stateDir = path.resolve(stateDir);
    this.stateFile = path.join(this.stateDir, 'state.json');
    this.downloadsDir = path.join(this.stateDir, 'downloads');
    this.qrDir = path.join(this.stateDir, 'qr');
    this.lockFile = path.join(this.stateDir, 'bridge.lock.json');
    this.state = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.stateFile)) return DEFAULT_STATE();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return DEFAULT_STATE();
      return {
        version: 1,
        credentials: parsed.credentials || null,
        cursor: typeof parsed.cursor === 'string' ? parsed.cursor : '',
        contextTokens:
          parsed.contextTokens && typeof parsed.contextTokens === 'object' ? parsed.contextTokens : {},
        contextTokenTimes:
          parsed.contextTokenTimes && typeof parsed.contextTokenTimes === 'object'
            ? parsed.contextTokenTimes
            : {},
        threadMap: parsed.threadMap && typeof parsed.threadMap === 'object' ? parsed.threadMap : {},
        recentSent: Array.isArray(parsed.recentSent) ? parsed.recentSent.slice(-MAX_RECENT_SENT) : [],
      };
    } catch {
      return DEFAULT_STATE();
    }
  }

  reload() {
    this.state = this.#load();
    return this.state;
  }

  #save() {
    writeAtomicPrivateJson(this.stateFile, this.state);
  }

  getCredentials() {
    return this.state.credentials ? { ...this.state.credentials } : null;
  }

  setCredentials({ botToken, ilinkBotId, ilinkUserId, baseUrl }) {
    this.state.credentials = {
      botToken: String(botToken || ''),
      ilinkBotId: String(ilinkBotId || ''),
      ilinkUserId: String(ilinkUserId || ''),
      baseUrl: String(baseUrl || ''),
      updatedAt: new Date().toISOString(),
    };
    this.#save();
    return this.getCredentials();
  }

  clearCredentials() {
    this.state.credentials = null;
    this.state.cursor = '';
    this.state.contextTokens = {};
    this.state.contextTokenTimes = {};
    this.state.threadMap = {};
    this.state.recentSent = [];
    this.#save();
  }

  getCursor() {
    return this.state.cursor || '';
  }

  getContextToken(userId) {
    const key = String(userId || '').trim();
    if (!key) return undefined;
    return this.state.contextTokens[key];
  }

  getContextTokenTime(userId) {
    const key = String(userId || '').trim();
    if (!key) return undefined;
    return this.state.contextTokenTimes[key];
  }

  listKnownUsers() {
    return Object.keys(this.state.contextTokens).map((userId) => ({
      userId,
      hasContextToken: Boolean(this.state.contextTokens[userId]),
      lastMessageTime: this.state.contextTokenTimes[userId] ?? null,
      threadId: this.state.threadMap[userId]?.threadId ?? null,
    }));
  }

  /**
   * Atomically persist a new sync cursor and/or monotonic context_tokens for a delivered batch.
   * Prevents older redeliveries from overwriting newer tokens and avoids disk writes on idle polls.
   */
  commitBatch({ cursor, tokenEntries = [] } = {}) {
    const nextTokens = { ...this.state.contextTokens };
    const nextTimes = { ...this.state.contextTokenTimes };

    for (const entry of tokenEntries) {
      if (!entry || typeof entry.userId !== 'string' || !entry.userId) continue;
      if (typeof entry.token !== 'string' || !entry.token) continue;
      const { userId, token, time } = entry;
      if (
        time !== undefined &&
        nextTimes[userId] !== undefined &&
        time < nextTimes[userId] &&
        token !== nextTokens[userId]
      ) {
        continue;
      }
      // Re-insert so LRU order reflects newest activity
      delete nextTokens[userId];
      nextTokens[userId] = token;
      if (time !== undefined) {
        nextTimes[userId] = nextTimes[userId] !== undefined ? Math.max(nextTimes[userId], time) : time;
      }
    }

    const keys = Object.keys(nextTokens);
    if (keys.length > MAX_CONTEXT_TOKENS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_CONTEXT_TOKENS)) {
        delete nextTokens[oldKey];
        delete nextTimes[oldKey];
      }
    }

    const nextCursor =
      typeof cursor === 'string' && cursor.trim() !== '' ? cursor : this.state.cursor;
    const tokensChanged =
      !mapsEqual(nextTokens, this.state.contextTokens) ||
      !mapsEqual(nextTimes, this.state.contextTokenTimes);
    const cursorChanged = nextCursor !== this.state.cursor;

    if (!tokensChanged && !cursorChanged) return false;

    this.state.contextTokens = nextTokens;
    this.state.contextTokenTimes = nextTimes;
    this.state.cursor = nextCursor;
    this.#save();
    return true;
  }

  getThreadId(userId) {
    return this.state.threadMap[String(userId || '')]?.threadId;
  }

  setThreadId(userId, threadId) {
    const key = String(userId || '').trim();
    if (!key || !threadId) return;
    this.reload();
    const prev = this.state.threadMap[key];
    this.state.threadMap[key] = {
      threadId: String(threadId),
      updatedAt: new Date().toISOString(),
      messageCount: (prev?.messageCount || 0) + 1,
    };
    this.#save();
  }

  clearThreadId(userId) {
    const key = String(userId || '').trim();
    if (!key) return;
    this.reload();
    if (!this.state.threadMap[key]) return;
    delete this.state.threadMap[key];
    this.#save();
  }

  recordSent({ ids = [], toUserId = '', text = '' }) {
    const normalizedIds = Array.from(
      new Set(ids.map((v) => String(v || '').trim()).filter((v) => v && v !== '0')),
    );
    if (normalizedIds.length === 0) return;
    this.reload();
    this.state.recentSent.push({
      ids: normalizedIds,
      toUserId: String(toUserId || ''),
      text: String(text || '').slice(0, 500),
      sentAt: new Date().toISOString(),
    });
    if (this.state.recentSent.length > MAX_RECENT_SENT) {
      this.state.recentSent = this.state.recentSent.slice(-MAX_RECENT_SENT);
    }
    this.#save();
  }

  findSentByIds(ids = []) {
    const set = new Set(ids.map((v) => String(v || '').trim()).filter(Boolean));
    if (set.size === 0) return undefined;
    for (let i = this.state.recentSent.length - 1; i >= 0; i -= 1) {
      const entry = this.state.recentSent[i];
      if (entry.ids.some((id) => set.has(id))) return entry;
    }
    return undefined;
  }

  saveDownload(fileName, bytes) {
    ensurePrivateDir(this.downloadsDir);
    const safeName = `${Date.now()}_${randomBytes(3).toString('hex')}_${sanitizeFileName(fileName)}`;
    const dest = path.join(this.downloadsDir, safeName);
    fs.writeFileSync(dest, bytes, { mode: 0o600 });
    return dest;
  }

  saveQrImage(loginId, bytes) {
    ensurePrivateDir(this.qrDir);
    const safeId = sanitizeFileName(loginId, 'qr');
    const dest = path.join(this.qrDir, `${safeId}.png`);
    fs.writeFileSync(dest, bytes, { mode: 0o600 });
    return dest;
  }

  acquireBridgeLock() {
    ensurePrivateDir(this.stateDir);
    const existing = this.getBridgeLockInfo();
    if (existing?.active && existing.pid !== process.pid) {
      throw new Error(`WeChat bridge daemon is already running (PID ${existing.pid}).`);
    }
    const payload = { pid: process.pid, startedAt: new Date().toISOString() };
    writeAtomicPrivateJson(this.lockFile, payload);
  }

  releaseBridgeLock() {
    try {
      if (!fs.existsSync(this.lockFile)) return;
      const info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      if (info?.pid === process.pid) {
        fs.unlinkSync(this.lockFile);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  getBridgeLockInfo() {
    if (!fs.existsSync(this.lockFile)) return null;
    try {
      const info = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      if (!info?.pid) return null;
      try {
        process.kill(info.pid, 0);
        return { active: true, ...info };
      } catch {
        return { active: false, ...info };
      }
    } catch {
      return null;
    }
  }

  getPublicStatus() {
    const creds = this.state.credentials;
    const bridge = this.getBridgeLockInfo();
    return {
      loggedIn: Boolean(creds?.botToken),
      account: creds
        ? {
            ilinkBotId: creds.ilinkBotId || null,
            ilinkUserId: creds.ilinkUserId || null,
            baseUrl: creds.baseUrl || null,
            tokenPreview: redactSecret(creds.botToken),
            updatedAt: creds.updatedAt || null,
          }
        : null,
      hasCursor: Boolean(this.state.cursor),
      cachedContextUsers: Object.keys(this.state.contextTokens).length,
      mappedThreads: Object.keys(this.state.threadMap).length,
      recentSentCount: this.state.recentSent.length,
      bridgeRunning: Boolean(bridge?.active),
      bridgePid: bridge?.active ? bridge.pid : null,
      stateDir: this.stateDir,
    };
  }
}
