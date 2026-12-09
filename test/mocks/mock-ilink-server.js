import { randomBytes } from 'node:crypto';
import http from 'node:http';

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Create a local mock Tencent iLink + C2C CDN HTTP server for automated tests.
 */
export async function startMockIlinkServer() {
  const state = {
    expectedToken: 'tok_mock_valid_12345',
    ilinkBotId: 'bot_mock_001',
    ilinkUserId: 'wx_user_owner',
    sessionStarted: false,
    sessionExpired: false,
    requireNotifyStart: true,
    qrStatusSequence: ['wait', 'scaned', 'confirmed'],
    qrBaseUrlOverride: undefined,
    updateQueue: [],
    cursorCounter: 0,
    sentMessages: [],
    typingCalls: [],
    cdnBlobs: new Map(),
    capturedHeaders: [],
    failSendOnChunkIndex: -1,
    uploadFullUrlOverride: undefined,
  };

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const rawBuf = await readBodyBuffer(req);

    if (url.pathname === '/ilink/bot/get_bot_qrcode') {
      const qrcode = `qr_${randomBytes(6).toString('hex')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          qrcode,
          qrcode_img_content: `https://liteapp.weixin.qq.com/q/${qrcode}`,
        }),
      );
      return;
    }

    if (url.pathname === '/ilink/bot/get_qrcode_status') {
      const next = state.qrStatusSequence.length > 1 ? state.qrStatusSequence.shift() : state.qrStatusSequence[0];
      if (next === 'confirmed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'confirmed',
            bot_token: state.expectedToken,
            ilink_bot_id: state.ilinkBotId,
            ilink_user_id: state.ilinkUserId,
            baseurl: state.qrBaseUrlOverride !== undefined ? state.qrBaseUrlOverride : baseUrl,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: next || 'wait' }));
      return;
    }

    if (url.pathname === '/c2c/upload' && req.method === 'POST') {
      const filekey = url.searchParams.get('filekey') || randomBytes(8).toString('hex');
      const dlParam = `dl_${filekey}_${randomBytes(4).toString('hex')}`;
      state.cdnBlobs.set(dlParam, rawBuf);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'x-encrypted-param': dlParam,
      });
      res.end('ok');
      return;
    }

    if (url.pathname === '/c2c/download' && req.method === 'GET') {
      const param = url.searchParams.get('encrypted_query_param') || '';
      const blob = state.cdnBlobs.get(param);
      if (!blob) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(blob);
      return;
    }

    // Authenticated control-plane endpoints
    if (url.pathname.startsWith('/ilink/bot/')) {
      state.capturedHeaders.push({
        path: url.pathname,
        appId: req.headers['ilink-app-id'],
        clientVersion: req.headers['ilink-app-clientversion'],
        uin: req.headers['x-wechat-uin'],
        authType: req.headers['authorizationtype'],
        auth: req.headers['authorization'],
      });

      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${state.expectedToken}` || req.headers.authorizationtype !== 'ilink_bot_token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 401, errmsg: 'invalid token' }));
        return;
      }

      const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {};

      if (url.pathname === '/ilink/bot/msg/notifystart') {
        if (state.sessionExpired) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: -14, errmsg: 'session timeout' }));
          return;
        }
        state.sessionStarted = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (url.pathname === '/ilink/bot/getupdates') {
        if (state.sessionExpired || (state.requireNotifyStart && !state.sessionStarted)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: -14, errmsg: 'session timeout' }));
          return;
        }
        const batch = state.updateQueue.splice(0, state.updateQueue.length);
        if (batch.length > 0) {
          state.cursorCounter += 1;
        }
        const cursor = batch.length > 0 ? `cur_${state.cursorCounter}` : body.get_updates_buf || 'cur_0';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ msgs: batch, get_updates_buf: cursor }));
        return;
      }

      if (url.pathname === '/ilink/bot/sendmessage') {
        const msgIndex = state.sentMessages.length;
        if (state.failSendOnChunkIndex >= 0 && msgIndex === state.failSendOnChunkIndex) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ret: -2, errmsg: 'simulated send failure' }));
          return;
        }
        const msgId = `wx_srv_${msgIndex + 1}`;
        state.sentMessages.push({ serverId: msgId, ...body.msg });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, msg_id: msgId }));
        return;
      }

      if (url.pathname === '/ilink/bot/getconfig') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, typing_ticket: 'ticket_mock_abc' }));
        return;
      }

      if (url.pathname === '/ilink/bot/sendtyping') {
        state.typingCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (url.pathname === '/ilink/bot/getuploadurl') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (state.uploadFullUrlOverride) {
          res.end(JSON.stringify({ ret: 0, upload_full_url: state.uploadFullUrlOverride }));
        } else {
          res.end(JSON.stringify({ ret: 0, upload_param: `up_${body.filekey}` }));
        }
        return;
      }
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    cdnUrl: `${baseUrl}/c2c`,
    state,
    pushInboundMessage(msg) {
      state.updateQueue.push(msg);
    },
    putCdnBlob(param, encryptedBytes) {
      state.cdnBlobs.set(param, encryptedBytes);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
