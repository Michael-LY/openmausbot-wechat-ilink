import { randomBytes } from 'node:crypto';
import http from 'node:http';

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    req.on('error', reject);
  });
}

/**
 * Create a local mock OpenMausBot Bot API HTTP server supporting:
 * - 200 immediate reply
 * - 202 working -> polling GET -> 200 reply
 * - 202 needs_approval -> manual approve -> 200 reply
 * - 401 / 404 / 429 error simulation
 */
export async function startMockOpenMausBotServer() {
  const state = {
    expectedApiKey: 'omb_test_key_secret',
    expectedBotId: 'bot-123',
    mode: 'immediate', // 'immediate' | 'working' | 'needs_approval' | 'error_502' | 'rate_limit_once'
    workingPollsBeforeReply: 2,
    threads: new Map(),
    receivedPosts: [],
    rateLimitedOnce: false,
  };

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const match = /^\/hooks\/api\/bots\/([^/]+)\/messages$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const botId = decodeURIComponent(match[1]);
    if (req.headers.authorization !== `Bearer ${state.expectedApiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (botId !== state.expectedBotId) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown bot' }));
      return;
    }

    if (req.method === 'POST') {
      const body = await readJson(req);
      state.receivedPosts.push(body);

      if (state.mode === 'rate_limit_once' && !state.rateLimitedOnce) {
        state.rateLimitedOnce = true;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ error: 'Too many requests' }));
        return;
      }

      if (state.mode === 'error_502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Engine error' }));
        return;
      }

      let threadId = body.thread;
      if (threadId && !state.threads.has(threadId)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No such thread' }));
        return;
      }
      if (!threadId) {
        threadId = `thr_${randomBytes(4).toString('hex')}`;
      }

      const replyText = `Echo(${threadId}): ${body.message}`;

      if (state.mode === 'working') {
        state.threads.set(threadId, {
          status: 'working',
          remainingPolls: state.workingPollsBeforeReply,
          reply: replyText,
        });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ thread: threadId, status: 'working' }));
        return;
      }

      if (state.mode === 'needs_approval') {
        state.threads.set(threadId, {
          status: 'needs_approval',
          remainingPolls: 0,
          reply: `Approved(${threadId}): ${body.message}`,
        });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ thread: threadId, status: 'needs_approval' }));
        return;
      }

      state.threads.set(threadId, { status: 'done', reply: replyText });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: replyText, thread: threadId }));
      return;
    }

    if (req.method === 'GET') {
      const threadId = url.searchParams.get('thread') || '';
      const entry = state.threads.get(threadId);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No such thread' }));
        return;
      }

      if (entry.status === 'needs_approval') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ thread: threadId, status: 'needs_approval' }));
        return;
      }

      if (entry.status === 'working') {
        if (entry.remainingPolls > 0) {
          entry.remainingPolls -= 1;
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ thread: threadId, status: 'working' }));
          return;
        }
        entry.status = 'done';
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reply: entry.reply, thread: threadId }));
      return;
    }

    res.writeHead(405);
    res.end('method not allowed');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    state,
    approveThread(threadId) {
      const entry = state.threads.get(threadId);
      if (entry) entry.status = 'done';
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
