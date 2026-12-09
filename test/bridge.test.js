import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IlinkSessionManager,
  StateStore,
  WeChatBotBridge,
  loadConfig,
} from '../src/index.js';
import { startMockIlinkServer } from './mocks/mock-ilink-server.js';
import { startMockOpenMausBotServer } from './mocks/mock-omb-bot-api.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omb-wx-bridge-'));
}

test('Bridge end-to-end: 200 immediate reply, thread continuity, and quoted reply', async () => {
  const ilink = await startMockIlinkServer();
  const omb = await startMockOpenMausBotServer();
  const dir = makeTempDir();

  try {
    const config = loadConfig({
      stateDir: dir,
      baseUrl: ilink.baseUrl,
      qrUrl: ilink.baseUrl,
      cdnUrl: ilink.cdnUrl,
      pollTimeoutMs: 1_000,
      openmausbotBaseUrl: omb.baseUrl,
      botId: omb.state.expectedBotId,
      botApiKey: omb.state.expectedApiKey,
      waitSeconds: 5,
      pollIntervalMs: 200,
    });
    const store = new StateStore(dir);
    store.setCredentials({
      botToken: ilink.state.expectedToken,
      ilinkBotId: ilink.state.ilinkBotId,
      ilinkUserId: ilink.state.ilinkUserId,
      baseUrl: ilink.baseUrl,
    });
    const session = new IlinkSessionManager({ config, store });
    const bridge = new WeChatBotBridge({ config, store, session });

    // Turn 1
    ilink.pushInboundMessage({
      msg_id: 'm1',
      from_user_id: 'wx_user_1',
      create_time: 100,
      context_token: 'ctx_1',
      item_list: [{ type: 1, text_item: { text: '你好 OpenMausBot' } }],
    });

    // Turn 2 (continuation in same thread + quote)
    ilink.pushInboundMessage({
      msg_id: 'm2',
      from_user_id: 'wx_user_1',
      create_time: 200,
      context_token: 'ctx_2',
      referenced_msg_id: 'wx_srv_1',
      item_list: [{ type: 1, text_item: { text: '继续追问' } }],
    });

    const controller = new AbortController();
    const runPromise = bridge.start({
      signal: controller.signal,
      pollRetryMs: 50,
    });

    // Wait for both replies to land in mock iLink
    const deadline = Date.now() + 5_000;
    while (ilink.state.sentMessages.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    controller.abort();
    await runPromise;

    assert.equal(ilink.state.sentMessages.length, 2);
    assert.equal(omb.state.receivedPosts.length, 2);
    assert.equal(omb.state.receivedPosts[0].thread, undefined);
    assert.ok(omb.state.receivedPosts[1].thread);
    assert.equal(omb.state.receivedPosts[1].thread, store.getThreadId('wx_user_1'));
    assert.match(omb.state.receivedPosts[1].message, /\[引用消息\] Echo/);
    assert.equal(ilink.state.sentMessages[1].context_token, 'ctx_2');
  } finally {
    await ilink.close();
    await omb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bridge handles Bot API 202 working + typing and 202 needs_approval + resume', async () => {
  const ilink = await startMockIlinkServer();
  const omb = await startMockOpenMausBotServer();
  const dir = makeTempDir();

  try {
    const config = loadConfig({
      stateDir: dir,
      baseUrl: ilink.baseUrl,
      qrUrl: ilink.baseUrl,
      cdnUrl: ilink.cdnUrl,
      pollTimeoutMs: 1_000,
      openmausbotBaseUrl: omb.baseUrl,
      botId: omb.state.expectedBotId,
      botApiKey: omb.state.expectedApiKey,
      waitSeconds: 5,
      pollIntervalMs: 200,
    });
    const store = new StateStore(dir);
    store.setCredentials({
      botToken: ilink.state.expectedToken,
      ilinkBotId: ilink.state.ilinkBotId,
      ilinkUserId: ilink.state.ilinkUserId,
      baseUrl: ilink.baseUrl,
    });
    const session = new IlinkSessionManager({ config, store });
    const bridge = new WeChatBotBridge({ config, store, session });

    // 1. Test 202 working -> eventual 200 reply
    omb.state.mode = 'working';
    omb.state.workingPollsBeforeReply = 2;
    ilink.state.sessionStarted = true;
    await session.processBatch(
      [
        {
          msg_id: 'w1',
          from_user_id: 'wx_user_w',
          create_time: 100,
          context_token: 'ctx_w1',
          item_list: [{ type: 1, text_item: { text: '慢任务测试' } }],
        },
      ],
      'cur_w1',
      { baseUrl: ilink.baseUrl, onMessage: (m) => bridge.handleInboundMessage(m) },
    );
    assert.ok(ilink.state.typingCalls.length >= 1);
    assert.match(ilink.state.sentMessages[0].item_list[0].text_item.text, /Echo\(/);

    // 2. Test 202 needs_approval -> sends WeChat notice -> approves -> sends final reply
    omb.state.mode = 'needs_approval';
    const approvalPromise = session.processBatch(
      [
        {
          msg_id: 'a1',
          from_user_id: 'wx_user_a',
          create_time: 200,
          context_token: 'ctx_a1',
          item_list: [{ type: 1, text_item: { text: '需要审批的操作' } }],
        },
      ],
      'cur_a1',
      { baseUrl: ilink.baseUrl, onMessage: (m) => bridge.handleInboundMessage(m) },
    );

    // Wait for approval notice to reach WeChat
    const waitStart = Date.now();
    while (ilink.state.sentMessages.length < 2 && Date.now() < waitStart + 3_000) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.match(ilink.state.sentMessages[1].item_list[0].text_item.text, /手动审批/);
    const threadId = store.getThreadId('wx_user_a');
    assert.ok(threadId);
    omb.approveThread(threadId);

    await approvalPromise;
    assert.equal(ilink.state.sentMessages.length, 3);
    assert.match(ilink.state.sentMessages[2].item_list[0].text_item.text, /Approved\(/);
  } finally {
    await ilink.close();
    await omb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bridge recovers from 404 stale thread, retries 429, and catches 502 without throwing', async () => {
  const ilink = await startMockIlinkServer();
  const omb = await startMockOpenMausBotServer();
  const dir = makeTempDir();

  try {
    const config = loadConfig({
      stateDir: dir,
      baseUrl: ilink.baseUrl,
      qrUrl: ilink.baseUrl,
      cdnUrl: ilink.cdnUrl,
      pollTimeoutMs: 1_000,
      openmausbotBaseUrl: omb.baseUrl,
      botId: omb.state.expectedBotId,
      botApiKey: omb.state.expectedApiKey,
      waitSeconds: 5,
      pollIntervalMs: 100,
    });
    const store = new StateStore(dir);
    store.setCredentials({
      botToken: ilink.state.expectedToken,
      ilinkBotId: ilink.state.ilinkBotId,
      ilinkUserId: ilink.state.ilinkUserId,
      baseUrl: ilink.baseUrl,
    });
    const session = new IlinkSessionManager({ config, store });
    const bridge = new WeChatBotBridge({ config, store, session });
    ilink.state.sessionStarted = true;

    // 1. Stale threadId triggers 404 -> cleared and retried on a fresh thread
    store.setThreadId('wx_user_stale', 'thr_nonexistent');
    await session.processBatch(
      [
        {
          msg_id: 's1',
          from_user_id: 'wx_user_stale',
          create_time: 100,
          context_token: 'ctx_s1',
          item_list: [{ type: 1, text_item: { text: '恢复会话' } }],
        },
      ],
      'cur_s1',
      { baseUrl: ilink.baseUrl, onMessage: (m) => bridge.handleInboundMessage(m) },
    );
    const recoveredThread = store.getThreadId('wx_user_stale');
    assert.ok(recoveredThread && recoveredThread !== 'thr_nonexistent');
    assert.match(ilink.state.sentMessages[0].item_list[0].text_item.text, /Echo\(/);

    // 2. Transient 429 retries automatically
    omb.state.mode = 'rate_limit_once';
    await session.processBatch(
      [
        {
          msg_id: 'r1',
          from_user_id: 'wx_user_stale',
          create_time: 200,
          context_token: 'ctx_r1',
          item_list: [{ type: 1, text_item: { text: '限流重试' } }],
        },
      ],
      'cur_r1',
      { baseUrl: ilink.baseUrl, onMessage: (m) => bridge.handleInboundMessage(m) },
    );
    assert.equal(ilink.state.sentMessages.length, 2);
    assert.match(ilink.state.sentMessages[1].item_list[0].text_item.text, /限流重试/);

    // 3. Stale 404 followed by 502 must not throw out of processBatch (cursor still advances)
    store.setThreadId('wx_user_err', 'thr_stale_502');
    omb.state.mode = 'error_502';
    await session.processBatch(
      [
        {
          msg_id: 'e1',
          from_user_id: 'wx_user_err',
          create_time: 300,
          context_token: 'ctx_e1',
          item_list: [{ type: 1, text_item: { text: '触发502' } }],
        },
      ],
      'cur_e1',
      { baseUrl: ilink.baseUrl, onMessage: (m) => bridge.handleInboundMessage(m) },
    );
    assert.equal(store.getCursor(), 'cur_e1');
    assert.match(ilink.state.sentMessages[2].item_list[0].text_item.text, /502/);
  } finally {
    await ilink.close();
    await omb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
