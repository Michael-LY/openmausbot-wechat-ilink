import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { FILE_BYTE_LIMIT, IMAGE_BYTE_LIMIT } from '../ilink/client.js';

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function errResult(error, extra = {}) {
  const message = error instanceof Error ? error.message : String(error);
  const payload = {
    ok: false,
    error: message,
    ...(error?.sessionExpired ? { sessionExpired: true } : {}),
    ...extra,
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Create and configure an McpServer instance bound to the shared iLink session & store.
 */
export function createWeChatMcpServer({ session, store, serverInfo } = {}) {
  const server = new McpServer({
    name: serverInfo?.name || 'openmausbot-wechat-ilink',
    version: serverInfo?.version || '0.1.0',
  });

  server.registerTool(
    'wechat_login_start',
    {
      title: 'Start WeChat iLink QR Login',
      description:
        'Request a Tencent iLink Bot login QR code. Returns loginId, qrContent, and a saved PNG file path (qrImagePath) for the user to scan with personal WeChat.',
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const res = await session.startLogin();
        return okResult({
          ok: true,
          loginId: res.loginId,
          qrContent: res.qrContent,
          qrImagePath: res.qrImagePath,
          expiresAt: res.expiresAt,
          instructions:
            'Display qrImagePath or qrContent to the user to scan with WeChat, then call wechat_login_status with loginId.',
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_login_status',
    {
      title: 'Check WeChat iLink QR Login Status',
      description:
        'Check or briefly wait for confirmation of a pending QR login session. Saves credentials and activates the session once confirmed.',
      inputSchema: {
        loginId: z.string().min(1).describe('Login handle returned by wechat_login_start'),
        waitSeconds: z
          .number()
          .min(0)
          .max(35)
          .optional()
          .describe('Seconds to wait for scan/confirmation (default 5, max 35)'),
        activateSession: z
          .boolean()
          .optional()
          .describe('Whether to immediately call msg/notifystart on confirmation (default true)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ loginId, waitSeconds = 5, activateSession = true }) => {
      try {
        const res = await session.checkLoginStatus(loginId, {
          timeoutMs: Math.max(1_000, Math.round(waitSeconds * 1000)),
          activateSession,
        });
        return okResult({ ok: true, loginId, ...res });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_connection_status',
    {
      title: 'Get WeChat iLink Connection Status',
      description:
        'Inspect local login status, cached context_token count, Bot API thread mappings, bridge daemon status, and optionally verify token health remotely.',
      inputSchema: {
        verifyRemote: z
          .boolean()
          .optional()
          .describe('If true, probe iLink server to verify the bot token is still active'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ verifyRemote = false } = {}) => {
      try {
        const status = await session.getConnectionStatus({ verifyRemote });
        return okResult({ ok: true, ...status });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_send_text',
    {
      title: 'Send Text Message via WeChat iLink',
      description:
        'Send a text reply to a paired WeChat user (automatically chunked at 1800 characters). Reuses the cached context_token unless overridden.',
      inputSchema: {
        text: z.string().min(1).describe('Message text to send'),
        toUserId: z
          .string()
          .optional()
          .describe('Target WeChat ilink user ID (defaults to the logged-in owner ilinkUserId)'),
        contextToken: z
          .string()
          .optional()
          .describe('Optional explicit iLink context_token override'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ text, toUserId, contextToken }) => {
      try {
        const res = await session.sendText({ toUserId, text, contextToken });
        return okResult({
          ok: true,
          toUserId: res.toUserId,
          messageId: res.messageId,
          chunkCount: res.parts.length,
          ids: res.ids,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_send_media',
    {
      title: 'Send Image or File via WeChat iLink',
      description:
        'Encrypt a local image or file with AES-128-ECB, upload it to Tencent C2C CDN, and send it to a paired WeChat user.',
      inputSchema: {
        filePath: z.string().min(1).describe('Absolute or relative path to the local file to send'),
        toUserId: z
          .string()
          .optional()
          .describe('Target WeChat ilink user ID (defaults to the logged-in owner ilinkUserId)'),
        kind: z
          .enum(['auto', 'image', 'file'])
          .optional()
          .describe('Media kind: auto detects PNG/JPEG/GIF/WebP as image, others as file'),
        contextToken: z
          .string()
          .optional()
          .describe('Optional explicit iLink context_token override'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ filePath, toUserId, kind = 'auto', contextToken }) => {
      try {
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved)) {
          return errResult(`File does not exist: ${resolved}`);
        }
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return errResult(`Path is not a regular file: ${resolved}`);
        }
        const maxAllowed = kind === 'image' ? IMAGE_BYTE_LIMIT : FILE_BYTE_LIMIT;
        if (stat.size > maxAllowed) {
          return errResult(`File size (${stat.size} bytes) exceeds limit (${maxAllowed} bytes)`);
        }
        const bytes = fs.readFileSync(resolved);
        const fileName = path.basename(resolved);
        const res = await session.sendMedia({
          toUserId,
          bytes,
          kind,
          fileName,
          contextToken,
        });
        return okResult({
          ok: true,
          toUserId: res.toUserId,
          messageId: res.messageId,
          kind: res.kind,
          fileName,
          byteLength: res.byteLength,
          ids: res.ids,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_poll_updates',
    {
      title: 'Poll New WeChat Inbound Messages',
      description:
        'Perform a bounded getupdates poll for new WeChat messages, save downloaded media locally, and update cached context_tokens and sync cursor. Refuses while the background bridge daemon is active unless force=true.',
      inputSchema: {
        waitSeconds: z
          .number()
          .min(0)
          .max(25)
          .optional()
          .describe('Long-poll wait time in seconds (default 2, max 25)'),
        downloadMedia: z
          .boolean()
          .optional()
          .describe('Whether to download & decrypt inbound images/files to local state dir (default true)'),
        force: z
          .boolean()
          .optional()
          .describe('Force polling even if a background bridge lock is detected (default false)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ waitSeconds = 2, downloadMedia = true, force = false } = {}) => {
      try {
        const lock = store.getBridgeLockInfo();
        if (lock?.active && !force) {
          return errResult(
            `Background bridge daemon (PID ${lock.pid}) is currently polling getupdates. Stop the bridge or pass force=true.`,
            { bridgeRunning: true, bridgePid: lock.pid },
          );
        }
        const res = await session.pollOnce({
          timeoutMs: Math.round(waitSeconds * 1000),
          downloadMedia,
        });
        return okResult({
          ok: true,
          count: res.messages.length,
          cursorUpdated: res.cursorUpdated,
          sessionReactivated: Boolean(res.sessionReactivated),
          messages: res.messages,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'wechat_logout',
    {
      title: 'Logout WeChat iLink Session',
      description:
        'Clear locally persisted iLink bot credentials, sync cursor, context_tokens, and Bot API thread mappings.',
      inputSchema: {
        confirm: z.boolean().optional().describe('Set true to confirm clearing local WeChat credentials'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirm = true } = {}) => {
      if (!confirm) {
        return okResult({ ok: false, loggedOut: false, reason: 'Confirmation was false' });
      }
      const res = session.logout();
      return okResult({ ok: true, ...res });
    },
  );

  return server;
}
