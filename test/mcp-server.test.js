import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  IlinkSessionManager,
  StateStore,
  loadConfig,
  startHttpMcpServer,
} from '../src/index.js';
import { startMockIlinkServer } from './mocks/mock-ilink-server.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omb-wx-mcp-'));
}

test('MCP Server over stdio registers all 7 tools and executes login/status/poll/send/logout', async () => {
  const mock = await startMockIlinkServer();
  const dir = makeTempDir();
  const cliPath = path.resolve(process.cwd(), 'src/cli.js');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, 'mcp', '--state-dir', dir],
    env: {
      ...process.env,
      WECHAT_ILINK_BASE_URL: mock.baseUrl,
      WECHAT_ILINK_QR_URL: mock.baseUrl,
      WECHAT_ILINK_CDN_URL: mock.cdnUrl,
      WECHAT_ILINK_POLL_TIMEOUT_MS: '2000',
    },
  });

  const client = new Client({ name: 'test-stdio-client', version: '1.0.0' });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'wechat_connection_status',
      'wechat_login_start',
      'wechat_login_status',
      'wechat_logout',
      'wechat_poll_updates',
      'wechat_send_media',
      'wechat_send_text',
    ]);

    // 1. Login start + confirm
    mock.state.qrStatusSequence = ['confirmed'];
    const startRes = await client.callTool({ name: 'wechat_login_start', arguments: {} });
    const startData = JSON.parse(startRes.content[0].text);
    assert.equal(startData.ok, true);
    assert.ok(startData.loginId);

    const statusRes = await client.callTool({
      name: 'wechat_login_status',
      arguments: { loginId: startData.loginId, waitSeconds: 2 },
    });
    const statusData = JSON.parse(statusRes.content[0].text);
    assert.equal(statusData.status, 'confirmed');

    // 2. Poll inbound message
    mock.pushInboundMessage({
      msg_id: 'mcp_in_1',
      from_user_id: 'wx_mcp_user',
      create_time: 500,
      context_token: 'ctx_mcp_1',
      item_list: [{ type: 1, text_item: { text: 'hello via MCP' } }],
    });

    const pollRes = await client.callTool({
      name: 'wechat_poll_updates',
      arguments: { waitSeconds: 1 },
    });
    const pollData = JSON.parse(pollRes.content[0].text);
    assert.equal(pollData.count, 1);
    assert.equal(pollData.messages[0].text, 'hello via MCP');

    // 3. Send text
    const sendRes = await client.callTool({
      name: 'wechat_send_text',
      arguments: { toUserId: 'wx_mcp_user', text: 'reply from MCP' },
    });
    const sendData = JSON.parse(sendRes.content[0].text);
    assert.equal(sendData.ok, true);
    assert.equal(mock.state.sentMessages.length, 1);
    assert.equal(mock.state.sentMessages[0].context_token, 'ctx_mcp_1');

    // 4. Send media
    const tmpImg = path.join(dir, 'sample.png');
    fs.writeFileSync(tmpImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const mediaRes = await client.callTool({
      name: 'wechat_send_media',
      arguments: { toUserId: 'wx_mcp_user', filePath: tmpImg },
    });
    const mediaData = JSON.parse(mediaRes.content[0].text);
    assert.equal(mediaData.ok, true);
    assert.equal(mediaData.kind, 'image');

    // 5. Connection status + logout
    const connRes = await client.callTool({
      name: 'wechat_connection_status',
      arguments: { verifyRemote: true },
    });
    const connData = JSON.parse(connRes.content[0].text);
    assert.equal(connData.remoteHealthy, true);

    const logoutRes = await client.callTool({ name: 'wechat_logout', arguments: { confirm: true } });
    assert.equal(JSON.parse(logoutRes.content[0].text).loggedOut, true);
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP Server over Streamable HTTP enforces Bearer auth and serves tools', async () => {
  const dir = makeTempDir();
  const config = loadConfig({
    stateDir: dir,
    mcpHttpHost: '127.0.0.1',
    mcpHttpPort: 0,
    mcpHttpToken: 'secret_mcp_bearer_xyz',
  });
  const store = new StateStore(dir);
  const session = new IlinkSessionManager({ config, store });
  const srv = await startHttpMcpServer({ config, session, store });

  try {
    // Reject unauthenticated request
    const unauth = await fetch(srv.endpointUrl, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // Connect with StreamableHTTPClientTransport + Bearer token
    const transport = new StreamableHTTPClientTransport(new URL(srv.endpointUrl), {
      requestInit: {
        headers: { Authorization: 'Bearer secret_mcp_bearer_xyz' },
      },
    });
    const client = new Client({ name: 'test-http-client', version: '1.0.0' });
    await client.connect(transport);

    const tools = await client.listTools();
    assert.equal(tools.tools.length, 7);

    const status = await client.callTool({ name: 'wechat_connection_status', arguments: {} });
    assert.equal(JSON.parse(status.content[0].text).loggedIn, false);

    await client.close();
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
