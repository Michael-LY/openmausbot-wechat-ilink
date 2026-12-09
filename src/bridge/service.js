import { BotApiError, OpenMausBotApiClient } from '../openmausbot/bot-api-client.js';

const TYPING_REFRESH_MS = 8_000;
const MAX_TRANSIENT_BOT_API_RETRIES = 2;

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
 * Format an inbound normalized iLink message for OpenMausBot Bot API.
 */
export function formatInboundForBotApi(msg) {
  const sections = [];

  if (msg.quote?.text) {
    sections.push(`[引用消息] ${msg.quote.text}`);
  } else if (msg.quote?.ids?.length) {
    sections.push(`[引用消息ID] ${msg.quote.ids[0]}`);
  }

  if (msg.text) {
    sections.push(msg.text);
  }

  for (const img of msg.images || []) {
    sections.push(`[图片附件] ${img.savedPath} (${img.mediaType}, ${img.byteLength} bytes)`);
  }

  for (const file of msg.files || []) {
    sections.push(`[文件附件] ${file.fileName} -> ${file.savedPath} (${file.byteLength} bytes)`);
  }

  return sections.join('\n').trim();
}

/**
 * Bidirectional bridge between WeChat iLink long-polling and OpenMausBot Bot API.
 */
export class WeChatBotBridge {
  constructor({ config, store, session, botApiClient, logger = console }) {
    this.config = config;
    this.store = store;
    this.session = session;
    this.botApi = botApiClient || new OpenMausBotApiClient(config);
    this.logger = logger;
    this.userQueues = new Map();
  }

  #enqueueUser(userId, fn) {
    const prev = this.userQueues.get(userId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
      if (this.userQueues.get(userId) === tracked) {
        this.userQueues.delete(userId);
      }
    });
    this.userQueues.set(userId, tracked);
    return tracked;
  }

  /**
   * Handle a single inbound WeChat message (serialized per user to respect Bot API thread locking).
   */
  async handleInboundMessage(msg, { signal } = {}) {
    const prompt = formatInboundForBotApi(msg);
    if (!prompt) return { skipped: true, reason: 'empty' };

    return this.#enqueueUser(msg.userId, async () => {
      let lastTypingAt = 0;
      const sendTypingThrottled = async () => {
        const now = Date.now();
        if (now - lastTypingAt < TYPING_REFRESH_MS) return;
        lastTypingAt = now;
        await this.session.sendTyping({ toUserId: msg.userId, status: 1, signal }).catch(() => {});
      };

      await sendTypingThrottled();

      const dispatchTurn = async (existingThread) =>
        this.botApi.sendMessage({
          message: prompt,
          thread: existingThread,
          onThreadCreated: (newThreadId) => {
            this.store.setThreadId(msg.userId, newThreadId);
          },
          onWorking: async () => {
            await sendTypingThrottled();
          },
          onNeedsApproval: async ({ thread }) => {
            const notice = [
              '该操作需要你在 OpenMausBot 客户端中手动审批。',
              `请打开 OpenMausBot 桌面/手机应用中的对应会话（thread: ${thread}）确认后，我将自动继续处理并回复你。`,
            ].join('\n');
            await this.session.sendText({ toUserId: msg.userId, text: notice, signal }).catch((err) => {
              this.logger?.warn?.(`[bridge] Failed to send approval notice to WeChat: ${err.message}`);
            });
          },
          signal,
        });

      let result;
      let threadId = this.store.getThreadId(msg.userId);
      let retriedMissingThread = false;
      let transientRetries = 0;

      while (true) {
        try {
          result = await dispatchTurn(threadId);
          break;
        } catch (err) {
          if (err instanceof BotApiError && err.missingThread && threadId && !retriedMissingThread) {
            retriedMissingThread = true;
            this.store.clearThreadId(msg.userId);
            threadId = undefined;
            continue;
          }
          if (
            err instanceof BotApiError &&
            err.retryable &&
            (err.status === 429 || err.threadBusy) &&
            transientRetries < MAX_TRANSIENT_BOT_API_RETRIES &&
            !signal?.aborted
          ) {
            transientRetries += 1;
            const delayMs = err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 2_000;
            await sleep(delayMs, signal);
            if (!signal?.aborted) continue;
          }
          const errMsg = err instanceof BotApiError ? err.userMessage : `处理失败：${err?.message ?? err}`;
          this.logger?.warn?.(`[bridge] Bot API error for user ${msg.userId}: ${err?.message ?? err}`);
          await this.session.sendText({ toUserId: msg.userId, text: errMsg, signal }).catch(() => {});
          return { delivered: false, error: err?.message ?? String(err) };
        }
      }

      if (result.thread) {
        this.store.setThreadId(msg.userId, result.thread);
      }

      const replyText = result.reply?.trim() || '（OpenMausBot 未返回文本内容）';
      await this.session.sendText({
        toUserId: msg.userId,
        text: replyText,
        signal,
      });

      return { delivered: true, thread: result.thread, replyLength: replyText.length };
    });
  }

  /**
   * Run the continuous WeChat <-> OpenMausBot bridge loop until `signal` aborts.
   */
  async start({ signal, onStatus, startRetryDelaysMs, pollRetryMs } = {}) {
    if (!this.config.openmausbot.botId || !this.config.openmausbot.botApiKey) {
      throw new Error('OPENMAUSBOT_BOT_ID and OPENMAUSBOT_BOT_API_KEY are required to start the bridge.');
    }

    this.store.acquireBridgeLock();
    try {
      await this.session.runPollingLoop({
        onStatus,
        startRetryDelaysMs,
        pollRetryMs,
        signal,
        onMessage: async (msg) => {
          await this.handleInboundMessage(msg, { signal });
        },
      });
    } finally {
      await Promise.allSettled(Array.from(this.userQueues.values()));
      this.store.releaseBridgeLock();
    }
  }
}
