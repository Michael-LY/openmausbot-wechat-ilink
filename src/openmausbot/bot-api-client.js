export const BOT_API_MAX_MESSAGE_CHARS = 20_000;
const DEFAULT_GET_DEADLINE_MS = 10 * 60_000;

export class BotApiError extends Error {
  constructor(message, opts = {}) {
    super(String(message), opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'BotApiError';
    this.status = opts.status;
    this.retryable = Boolean(opts.retryable);
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.missingThread = Boolean(opts.missingThread);
    this.threadBusy = Boolean(opts.threadBusy);
    this.userMessage = opts.userMessage || String(message);
  }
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

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after')?.trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

export function clampBotMessage(text, limit = BOT_API_MAX_MESSAGE_CHARS) {
  const str = String(text ?? '');
  if (str.length <= limit) return str;
  const notice = '\n\n[Truncated: exceeded 20,000 character Bot API limit]';
  return str.slice(0, Math.max(0, limit - notice.length)) + notice;
}

function mapHttpFailure(status, headers, bodyText) {
  const detail = bodyText ? ` (${bodyText.slice(0, 200)})` : '';
  switch (status) {
    case 400:
      return new BotApiError(`Bot API rejected request payload${detail}`, {
        status,
        userMessage: 'OpenMausBot Bot API rejected the message format (400).',
      });
    case 401:
      return new BotApiError('Bot API key was rejected (401)', {
        status,
        userMessage: 'OpenMausBot Bot API authentication failed (401). Please check OPENMAUSBOT_BOT_API_KEY.',
      });
    case 403:
      return new BotApiError(`Bot API access forbidden or disabled (403)${detail}`, {
        status,
        userMessage: 'OpenMausBot Bot API is disabled or forbidden for this bot (403).',
      });
    case 404:
      return new BotApiError('Bot API thread not found (404)', {
        status,
        missingThread: true,
        userMessage: 'The conversation thread no longer exists on OpenMausBot (404).',
      });
    case 409:
      return new BotApiError('Bot thread is still working or busy (409)', {
        status,
        retryable: true,
        threadBusy: true,
        userMessage: 'OpenMausBot is still busy with a previous turn (409). Please try again shortly.',
      });
    case 413:
      return new BotApiError('Bot API payload exceeded 256 KB limit (413)', {
        status,
        userMessage: 'Message payload was too large for OpenMausBot Bot API (413).',
      });
    case 415:
      return new BotApiError('Bot API unsupported media type (415)', { status });
    case 429: {
      const retryAfterSeconds = parseRetryAfter(headers) ?? 10;
      return new BotApiError(`Bot API rate limited (429), retry after ${retryAfterSeconds}s`, {
        status,
        retryable: true,
        retryAfterSeconds,
        userMessage: `OpenMausBot Bot API rate limit reached (429). Retrying in ${retryAfterSeconds}s.`,
      });
    }
    case 502:
      return new BotApiError('OpenMausBot bot could not answer (502)', {
        status,
        userMessage: 'OpenMausBot failed to generate a reply (502). Check the Bot API card in OpenMausBot.',
      });
    default:
      return new BotApiError(`OpenMausBot Bot API error HTTP ${status}${detail}`, {
        status,
        retryable: status >= 500,
        userMessage: `OpenMausBot Bot API returned HTTP ${status}.`,
      });
  }
}

/**
 * Client for OpenMausBot Bot API (`/hooks/api/bots/<botId>/messages`).
 */
export class OpenMausBotApiClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  #endpointUrl(query = '') {
    const { baseUrl, botId } = this.config.openmausbot;
    if (!baseUrl || !botId) {
      throw new BotApiError('OPENMAUSBOT_BASE_URL and OPENMAUSBOT_BOT_ID must be configured');
    }
    if (!this.config.openmausbot.botApiKey) {
      throw new BotApiError('OPENMAUSBOT_BOT_API_KEY must be configured');
    }
    const base = baseUrl.replace(/\/+$/, '');
    return `${base}/hooks/api/bots/${encodeURIComponent(botId)}/messages${query}`;
  }

  #authHeaders(extra = {}) {
    return {
      Authorization: `Bearer ${this.config.openmausbot.botApiKey}`,
      ...extra,
    };
  }

  async #parseJsonSafe(response) {
    const text = await response.text().catch(() => '');
    if (!text) return { json: undefined, text: '' };
    try {
      return { json: JSON.parse(text), text };
    } catch {
      return { json: undefined, text };
    }
  }

  /**
   * Send one message turn to OpenMausBot Bot API and wait/poll until completion.
   * Handles 200 (reply), 202 (working), and 202 (needs_approval).
   */
  async sendMessage({
    message,
    thread,
    waitSeconds = this.config.openmausbot.waitSeconds,
    pollIntervalMs = this.config.openmausbot.pollIntervalMs,
    maxWaitTotalMs = DEFAULT_GET_DEADLINE_MS,
    onThreadCreated,
    onWorking,
    onNeedsApproval,
    signal,
  }) {
    const url = this.#endpointUrl();
    const body = {
      message: clampBotMessage(message),
      wait: Math.min(300, Math.max(1, Math.floor(waitSeconds))),
      ...(thread ? { thread } : {}),
    };

    const requestTimeoutMs = (body.wait + 20) * 1000;
    const reqController = new AbortController();
    const reqTimer = setTimeout(() => reqController.abort(new Error('Bot API POST timeout')), requestTimeoutMs);
    reqTimer.unref?.();
    const postSignal = signal
      ? AbortSignal.any([reqController.signal, signal])
      : reqController.signal;

    let response;
    try {
      response = await this.fetch(url, {
        method: 'POST',
        headers: this.#authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: postSignal,
      });
    } finally {
      clearTimeout(reqTimer);
    }

    const { json, text } = await this.#parseJsonSafe(response);
    if (!response.ok) {
      throw mapHttpFailure(response.status, response.headers, text);
    }

    if (response.status === 200) {
      const resolvedThread = String(json?.thread ?? thread ?? '');
      if (resolvedThread && resolvedThread !== thread) {
        await onThreadCreated?.(resolvedThread);
      }
      return {
        reply: String(json?.reply ?? ''),
        thread: resolvedThread,
      };
    }

    if (response.status === 202) {
      const activeThread = String(json?.thread ?? thread ?? '');
      if (!activeThread) {
        throw new BotApiError('Bot API returned 202 without a thread ID', { status: 202 });
      }
      if (activeThread !== thread) {
        await onThreadCreated?.(activeThread);
      }

      return this.pollThread(activeThread, {
        initialStatus: String(json?.status ?? 'working'),
        pollIntervalMs,
        maxWaitTotalMs,
        onWorking,
        onNeedsApproval,
        signal,
      });
    }

    throw new BotApiError(`Unexpected Bot API status ${response.status}`, { status: response.status });
  }

  /**
   * Poll `GET /hooks/api/bots/<botId>/messages?thread=<id>` until a 200 reply or terminal error.
   */
  async pollThread(
    threadId,
    {
      initialStatus = 'working',
      pollIntervalMs = this.config.openmausbot.pollIntervalMs,
      maxWaitTotalMs = DEFAULT_GET_DEADLINE_MS,
      onWorking,
      onNeedsApproval,
      signal,
    } = {},
  ) {
    const deadline = Date.now() + maxWaitTotalMs;
    let notifiedApproval = false;

    if (initialStatus === 'needs_approval') {
      notifiedApproval = true;
      await onNeedsApproval?.({ thread: threadId });
    } else {
      await onWorking?.({ thread: threadId });
    }

    while (!signal?.aborted) {
      if (Date.now() >= deadline) {
        throw new BotApiError('Timed out waiting for OpenMausBot Bot API reply', {
          status: 504,
          retryable: true,
          userMessage: 'OpenMausBot took too long to finish this task. Check the thread in the OpenMausBot app.',
        });
      }

      await sleep(pollIntervalMs, signal);
      if (signal?.aborted) break;

      const getUrl = this.#endpointUrl(`?thread=${encodeURIComponent(threadId)}`);
      const res = await this.fetch(getUrl, {
        method: 'GET',
        headers: this.#authHeaders(),
        redirect: 'error',
        signal,
      });

      const { json, text } = await this.#parseJsonSafe(res);
      if (res.status === 429) {
        const retrySec = parseRetryAfter(res.headers) ?? 5;
        await sleep(retrySec * 1000, signal);
        continue;
      }
      if (!res.ok) {
        throw mapHttpFailure(res.status, res.headers, text);
      }

      if (res.status === 200) {
        return {
          reply: String(json?.reply ?? ''),
          thread: String(json?.thread ?? threadId),
        };
      }

      if (res.status === 202) {
        const status = String(json?.status ?? 'working');
        if (status === 'needs_approval') {
          if (!notifiedApproval) {
            notifiedApproval = true;
            await onNeedsApproval?.({ thread: threadId });
          }
        } else {
          notifiedApproval = false;
          await onWorking?.({ thread: threadId });
        }
        continue;
      }

      throw new BotApiError(`Unexpected Bot API GET status ${res.status}`, { status: res.status });
    }

    throw new BotApiError('Bot API polling aborted');
  }
}
