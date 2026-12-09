import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_ILINK_CDN_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_OMB_BASE_URL = 'http://127.0.0.1:4120';
export const DEFAULT_POLL_TIMEOUT_MS = 35_000;
export const DEFAULT_BOT_WAIT_SECONDS = 50;
export const DEFAULT_BOT_POLL_INTERVAL_MS = 2_500;
export const DEFAULT_MCP_HTTP_HOST = '127.0.0.1';
export const DEFAULT_MCP_HTTP_PORT = 3912;

export const OFFICIAL_CDN_HOSTS = new Set([
  'novac2c.cdn.weixin.qq.com',
  'ilinkai.weixin.qq.com',
  'wx.qlogo.cn',
  'thirdwx.qlogo.cn',
  'res.wx.qq.com',
  'mmbiz.qpic.cn',
  'mmbiz.qlogo.cn',
]);

/**
 * Check whether a hostname belongs to an official Tencent WeChat/Weixin domain.
 */
export function isOfficialWeixinHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return /(^|\.)(wechat|weixin)\.qq\.com$/i.test(host) || /(^|\.)wechat\.com$/i.test(host);
}

/**
 * Check whether `url` matches the exact origin (scheme + host + port) of any entry in `bases`.
 * Entries with userinfo or non-HTTP(S) schemes are ignored.
 */
export function hasMatchingOrigin(url, bases = []) {
  for (const raw of bases) {
    if (!raw) continue;
    try {
      const candidate = new URL(String(raw));
      if (
        (candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
        candidate.username === '' &&
        candidate.password === '' &&
        candidate.origin === url.origin
      ) {
        return true;
      }
    } catch {
      // Ignore malformed configured origin entries
    }
  }
  return false;
}

/**
 * Validate a server-supplied iLink `baseurl` against official HTTPS Weixin hosts
 * or explicitly configured relay origins to prevent MITM/SSRF redirection.
 */
export function trustedIlinkBase(raw, configuredBases = []) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.includes('?') || trimmed.includes('#')) return undefined;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;

  const isOfficial =
    isOfficialWeixinHost(url.hostname) &&
    url.protocol === 'https:' &&
    (url.port === '' || url.port === '443');

  return isOfficial || hasMatchingOrigin(url, configuredBases) ? trimmed : undefined;
}

/**
 * Validate an inbound or upload media URL against official Tencent CDN hosts
 * or explicitly trusted relay/CDN origins. Refuses userinfo and non-HTTP(S) schemes.
 */
export function trustedMediaUrl(rawOrUrl, customBases = []) {
  let url;
  try {
    url = rawOrUrl instanceof URL ? rawOrUrl : new URL(String(rawOrUrl));
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;

  const allowedCustom = hasMatchingOrigin(url, customBases);
  const trustedProdHost =
    (OFFICIAL_CDN_HOSTS.has(url.hostname) || isOfficialWeixinHost(url.hostname)) &&
    url.protocol === 'https:' &&
    (url.port === '' || url.port === '443');

  return allowedCustom || trustedProdHost;
}

/**
 * Normalize a base URL so it ends with exactly one trailing slash.
 */
export function withTrailingSlash(value) {
  return `${String(value || '').replace(/\/+$/, '')}/`;
}

/**
 * Mask a secret for safe display in logs or status outputs.
 */
export function redactSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return null;
  if (secret.length <= 8) return '***';
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

/**
 * Load key=value pairs from a .env file without overriding existing environment variables.
 */
export function loadDotEnvFile(filePath = path.resolve(process.cwd(), '.env'), targetEnv = process.env) {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== '') continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
  return true;
}

function parseIntInRange(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

function parseCsvOrigins(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Build normalized runtime configuration from environment variables and optional overrides.
 */
export function loadConfig(overrides = {}, env = process.env) {
  const stateDir = path.resolve(
    overrides.stateDir ||
      env.WECHAT_ILINK_STATE_DIR ||
      path.join(os.homedir(), '.openmausbot-wechat-ilink'),
  );

  const baseUrl = String(overrides.baseUrl || env.WECHAT_ILINK_BASE_URL || DEFAULT_ILINK_BASE_URL).trim();
  const qrUrl = String(overrides.qrUrl || env.WECHAT_ILINK_QR_URL || baseUrl).trim();
  const cdnUrl = String(overrides.cdnUrl || env.WECHAT_ILINK_CDN_URL || DEFAULT_ILINK_CDN_URL).trim();

  const extraTrusted = parseCsvOrigins(env.WECHAT_ILINK_TRUSTED_ORIGINS);
  const trustedOrigins = Array.from(
    new Set(
      [baseUrl, qrUrl, cdnUrl, ...extraTrusted, ...(overrides.trustedOrigins || [])].filter(Boolean),
    ),
  );

  const pollTimeoutMs = parseIntInRange(
    overrides.pollTimeoutMs ?? env.WECHAT_ILINK_POLL_TIMEOUT_MS,
    DEFAULT_POLL_TIMEOUT_MS,
    1_000,
    120_000,
  );

  const ombBaseUrl = String(
    overrides.openmausbotBaseUrl ||
      env.OPENMAUSBOT_BASE_URL ||
      env.OMB_BASE_URL ||
      DEFAULT_OMB_BASE_URL,
  )
    .trim()
    .replace(/\/+$/, '');

  const ombBotId = String(overrides.botId || env.OPENMAUSBOT_BOT_ID || env.OMB_BOT_ID || '').trim();
  const ombBotApiKey = String(
    overrides.botApiKey || env.OPENMAUSBOT_BOT_API_KEY || env.OMB_BOT_API_KEY || '',
  ).trim();

  const waitSeconds = parseIntInRange(
    overrides.waitSeconds ?? env.OPENMAUSBOT_BOT_WAIT_SECONDS,
    DEFAULT_BOT_WAIT_SECONDS,
    1,
    300,
  );

  const pollIntervalMs = parseIntInRange(
    overrides.pollIntervalMs ?? env.OPENMAUSBOT_POLL_INTERVAL_MS,
    DEFAULT_BOT_POLL_INTERVAL_MS,
    200,
    30_000,
  );

  const mcpHttpHost = String(overrides.mcpHttpHost || env.WECHAT_MCP_HTTP_HOST || DEFAULT_MCP_HTTP_HOST).trim();
  const mcpHttpPort = parseIntInRange(
    overrides.mcpHttpPort ?? env.WECHAT_MCP_HTTP_PORT,
    DEFAULT_MCP_HTTP_PORT,
    0,
    65535,
  );
  const mcpHttpToken = String(overrides.mcpHttpToken || env.WECHAT_MCP_HTTP_TOKEN || '').trim();

  return {
    stateDir,
    ilink: {
      baseUrl,
      qrUrl,
      cdnUrl,
      trustedOrigins,
      pollTimeoutMs,
    },
    openmausbot: {
      baseUrl: ombBaseUrl,
      botId: ombBotId,
      botApiKey: ombBotApiKey,
      waitSeconds,
      pollIntervalMs,
    },
    mcpHttp: {
      host: mcpHttpHost,
      port: mcpHttpPort,
      token: mcpHttpToken,
    },
  };
}
