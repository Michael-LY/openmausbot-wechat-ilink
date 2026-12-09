import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_CONTEXT_TOKENS, MAX_RECENT_SENT, StateStore, sanitizeFileName } from '../src/index.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omb-wx-store-'));
}

test('StateStore persists credentials, cursor, and monotonic context_tokens', () => {
  const dir = makeTempDir();
  try {
    const store = new StateStore(dir);
    store.setCredentials({
      botToken: 'tok_secret_123456',
      ilinkBotId: 'bot_1',
      ilinkUserId: 'user_1',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });

    // Commit newer token
    const changed = store.commitBatch({
      cursor: 'cur_10',
      tokenEntries: [{ userId: 'u1', token: 'ctx_t200', time: 200 }],
    });
    assert.equal(changed, true);

    // Idle commit with identical state writes nothing
    assert.equal(store.commitBatch({ cursor: 'cur_10', tokenEntries: [] }), false);

    // Older token must NEVER overwrite newer persisted token
    store.commitBatch({
      cursor: 'cur_11',
      tokenEntries: [{ userId: 'u1', token: 'ctx_stale_100', time: 100 }],
    });
    assert.equal(store.getContextToken('u1'), 'ctx_t200');
    assert.equal(store.getContextTokenTime('u1'), 200);
    assert.equal(store.getCursor(), 'cur_11');

    // Reload from disk and verify redaction in public status
    const reloaded = new StateStore(dir);
    assert.equal(reloaded.getContextToken('u1'), 'ctx_t200');
    const summary = reloaded.getPublicStatus();
    assert.equal(summary.loggedIn, true);
    assert.ok(!JSON.stringify(summary).includes('tok_secret_123456'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('StateStore caps context_tokens at 500 and recentSent at 20', () => {
  const dir = makeTempDir();
  try {
    const store = new StateStore(dir);
    const entries = [];
    for (let i = 0; i < MAX_CONTEXT_TOKENS + 25; i += 1) {
      entries.push({ userId: `u_${i}`, token: `tok_${i}`, time: i + 1 });
    }
    store.commitBatch({ cursor: 'cur_cap', tokenEntries: entries });
    assert.equal(Object.keys(store.state.contextTokens).length, MAX_CONTEXT_TOKENS);
    assert.equal(store.getContextToken('u_0'), undefined);
    assert.equal(store.getContextToken(`u_${MAX_CONTEXT_TOKENS + 24}`), `tok_${MAX_CONTEXT_TOKENS + 24}`);

    for (let i = 0; i < MAX_RECENT_SENT + 5; i += 1) {
      store.recordSent({ ids: [`msg_${i}`], toUserId: 'u1', text: `text ${i}` });
    }
    assert.equal(store.state.recentSent.length, MAX_RECENT_SENT);
    assert.equal(store.findSentByIds(['msg_0']), undefined);
    assert.equal(store.findSentByIds([`msg_${MAX_RECENT_SENT + 4}`])?.text, `text ${MAX_RECENT_SENT + 4}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeFileName prevents directory traversal', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('..\\..\\evil.exe'), 'evil.exe');
  assert.equal(sanitizeFileName('..'), 'file.bin');
});

test('StateStore.acquireBridgeLock rejects concurrent active PID', () => {
  const dir = makeTempDir();
  try {
    const store = new StateStore(dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      store.lockFile,
      JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }),
      'utf8',
    );
    assert.throws(() => store.acquireBridgeLock(), /already running/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
