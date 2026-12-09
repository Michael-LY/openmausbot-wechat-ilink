import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IlinkClient,
  IlinkSessionManager,
  StateStore,
  encryptAes128Ecb,
  loadConfig,
  normalizeInboundMessage,
} from '../src/index.js';
import { startMockIlinkServer } from './mocks/mock-ilink-server.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omb-wx-ilink-'));
}

test('QR login flow, untrusted baseurl rejection, notifystart, and -14 expiry', async () => {
  const mock = await startMockIlinkServer();
  const dir = makeTempDir();
  try {
    const config = loadConfig({
      stateDir: dir,
      baseUrl: mock.baseUrl,
      qrUrl: mock.baseUrl,
      cdnUrl: mock.cdnUrl,
      pollTimeoutMs: 2_000,
    });
    const store = new StateStore(dir);
    const session = new IlinkSessionManager({ config, store });

    // 1. Untrusted dynamic baseurl must be rejected
    mock.state.qrStatusSequence = ['confirmed'];
    mock.state.qrBaseUrlOverride = 'https://evil-attacker.example.com';
    const badStart = await session.startLogin();
    await assert.rejects(
      () => session.checkLoginStatus(badStart.loginId, { timeoutMs: 2_000 }),
      /Untrusted iLink baseurl/,
    );
    assert.equal(store.getCredentials(), null);

    // 2. Normal login flow: wait -> scaned -> confirmed -> notifystart
    mock.state.qrBaseUrlOverride = undefined;
    mock.state.qrStatusSequence = ['wait', 'scaned', 'confirmed'];
    const started = await session.startLogin();
    assert.ok(started.loginId.startsWith('wx_'));
    assert.ok(fs.existsSync(started.qrImagePath));

    assert.equal((await session.checkLoginStatus(started.loginId, { timeoutMs: 2_000 })).status, 'waiting');
    assert.equal((await session.checkLoginStatus(started.loginId, { timeoutMs: 2_000 })).status, 'scanned');
    const done = await session.checkLoginStatus(started.loginId, { timeoutMs: 2_000 });
    assert.equal(done.status, 'confirmed');
    assert.equal(done.account.ilinkUserId, 'wx_user_owner');
    assert.equal(mock.state.sessionStarted, true);

    // Check required protocol headers
    const notifyHdr = mock.state.capturedHeaders.find((h) => h.path === '/ilink/bot/msg/notifystart');
    assert.equal(notifyHdr.appId, 'bot');
    assert.equal(notifyHdr.authType, 'ilink_bot_token');
    assert.ok(notifyHdr.uin);

    // 3. Session expiry (-14) surfaces sessionExpired error
    mock.state.sessionExpired = true;
    await assert.rejects(
      () => session.pollOnce({ timeoutMs: 500, activateIfNeeded: true }),
      (err) => err.sessionExpired === true && err.permanent === true,
    );
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getupdates cursor persistence, 1800-char chunking, media encrypt/upload/download/decrypt, and typing', async () => {
  const mock = await startMockIlinkServer();
  const dir = makeTempDir();
  try {
    const config = loadConfig({
      stateDir: dir,
      baseUrl: mock.baseUrl,
      qrUrl: mock.baseUrl,
      cdnUrl: mock.cdnUrl,
      pollTimeoutMs: 2_000,
    });
    const store = new StateStore(dir);
    store.setCredentials({
      botToken: mock.state.expectedToken,
      ilinkBotId: mock.state.ilinkBotId,
      ilinkUserId: mock.state.ilinkUserId,
      baseUrl: mock.baseUrl,
    });
    mock.state.sessionStarted = true;

    const client = new IlinkClient(config);
    const session = new IlinkSessionManager({ config, store, client });

    // Prepare inbound encrypted image on mock CDN
    const imgKey = randomBytes(16);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    mock.putCdnBlob('dl_inbound_img', encryptAes128Ecb(pngBytes, imgKey));

    mock.pushInboundMessage({
      msg_id: 'in_msg_1',
      from_user_id: 'wx_friend_1',
      create_time: 1700000100,
      context_token: 'ctx_friend_1_latest',
      item_list: [
        { type: 1, text_item: { text: '看这张图' } },
        { type: 3, voice_item: { text: '语音转写内容' } },
        {
          type: 2,
          image_item: {
            media: {
              encrypt_query_param: 'dl_inbound_img',
              aes_key: Buffer.from(imgKey.toString('hex')).toString('base64'),
            },
          },
        },
      ],
    });

    const polled = await session.pollOnce({ timeoutMs: 500, downloadMedia: true });
    assert.equal(polled.messages.length, 1);
    assert.equal(polled.cursorUpdated, true);
    assert.equal(store.getCursor(), 'cur_1');
    assert.equal(store.getContextToken('wx_friend_1'), 'ctx_friend_1_latest');
    assert.equal(polled.messages[0].text, '看这张图\n语音转写内容');
    assert.equal(polled.messages[0].images.length, 1);
    assert.deepEqual(fs.readFileSync(polled.messages[0].images[0].savedPath), pngBytes);

    // Long text reply > 1800 chars splits into 2 chunks carrying context_token
    const longReply = `${'A'.repeat(1850)} end`;
    const sent = await session.sendText({ toUserId: 'wx_friend_1', text: longReply });
    assert.equal(sent.parts.length, 2);
    assert.equal(mock.state.sentMessages.length, 2);
    assert.equal(mock.state.sentMessages[0].context_token, 'ctx_friend_1_latest');
    assert.equal(mock.state.sentMessages[1].context_token, 'ctx_friend_1_latest');
    assert.ok(mock.state.sentMessages[0].item_list[0].text_item.text.length <= 1800);

    // Outbound image encryption + CDN upload + sendmessage
    const outMedia = await session.sendMedia({
      toUserId: 'wx_friend_1',
      bytes: pngBytes,
      kind: 'image',
      fileName: 'photo.png',
    });
    assert.equal(outMedia.kind, 'image');
    const lastSent = mock.state.sentMessages.at(-1);
    assert.equal(lastSent.item_list[0].type, 2);
    const mediaDesc = lastSent.item_list[0].image_item.media;
    const uploadedCipher = mock.state.cdnBlobs.get(mediaDesc.encrypt_query_param);
    assert.ok(uploadedCipher);

    // Typing indicator
    assert.equal(await session.sendTyping({ toUserId: 'wx_friend_1' }), true);
    assert.equal(mock.state.typingCalls.length, 1);
    assert.equal(mock.state.typingCalls[0].typing_ticket, 'ticket_mock_abc');

    // Outbound echo (message_type: 2) is ignored by normalizeInboundMessage
    assert.equal(
      normalizeInboundMessage({
        msg_id: 'echo_1',
        from_user_id: 'wx_friend_1',
        message_type: 2,
        item_list: [{ type: 1, text_item: { text: 'echo' } }],
      }),
      undefined,
    );
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
