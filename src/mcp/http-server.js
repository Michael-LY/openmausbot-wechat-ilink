import { randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createWeChatMcpServer } from './tools.js';

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function constantTimeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req, limit = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJsonError(res, status, code, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }),
  );
}

/**
 * Start a Streamable HTTP MCP server for OpenMausBot ("Connect to a URL").
 */
export async function startHttpMcpServer({
  config,
  session,
  store,
  serverInfo,
  logger = console,
} = {}) {
  const host = config.mcpHttp.host;
  const port = config.mcpHttp.port;
  const expectedToken = config.mcpHttp.token;

  if (!LOOPBACK_HOSTS.has(host) && !expectedToken) {
    throw new Error(
      `Refusing to bind Streamable HTTP MCP server on non-loopback host "${host}" without WECHAT_MCP_HTTP_TOKEN.`,
    );
  }

  const sessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJsonError(res, 400, -32600, 'Bad Request: invalid URL or Host header');
      return;
    }

    if (url.pathname === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'openmausbot-wechat-ilink-mcp' }));
      return;
    }

    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    if (expectedToken) {
      const authHeader = String(req.headers.authorization || '');
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      const token = match ? match[1].trim() : '';
      if (!constantTimeTokenMatch(token, expectedToken)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    const sessionId = req.headers['mcp-session-id'];
    const sid = typeof sessionId === 'string' ? sessionId : undefined;

    try {
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        if (sid && sessions.has(sid)) {
          const entry = sessions.get(sid);
          await entry.transport.handleRequest(req, res, body);
          return;
        }
        if (!sid && isInitializeRequest(body)) {
          const mcpServer = createWeChatMcpServer({ session, store, serverInfo });
          let transport;
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSid) => {
              sessions.set(newSid, { server: mcpServer, transport });
            },
          });
          transport.onclose = () => {
            if (transport.sessionId) sessions.delete(transport.sessionId);
            mcpServer.close().catch(() => {});
          };
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        sendJsonError(res, 400, -32000, 'Bad Request: missing or invalid MCP session ID');
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        if (!sid || !sessions.has(sid)) {
          sendJsonError(res, 404, -32001, 'MCP session not found');
          return;
        }
        const entry = sessions.get(sid);
        await entry.transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
    } catch (err) {
      const status = err?.status || 500;
      logger?.error?.('[mcp-http] Request error:', err?.message ?? err);
      if (!res.headersSent) {
        sendJsonError(res, status, -32603, err?.message ?? 'Internal server error');
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const endpointUrl = `http://${formattedHost}:${actualPort}/mcp`;

  return {
    httpServer,
    endpointUrl,
    port: actualPort,
    close: async () => {
      for (const entry of sessions.values()) {
        await entry.transport.close().catch(() => {});
        await entry.server.close().catch(() => {});
      }
      sessions.clear();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
