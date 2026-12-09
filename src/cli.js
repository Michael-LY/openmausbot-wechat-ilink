#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadDotEnvFile } from './config.js';
import { IlinkClient } from './ilink/client.js';
import { IlinkSessionManager } from './ilink/session.js';
import { StateStore } from './store.js';
import { WeChatBotBridge } from './bridge/service.js';
import { startStdioMcpServer } from './mcp/stdio-server.js';
import { startHttpMcpServer } from './mcp/http-server.js';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags };
}

function printHelp() {
  process.stderr.write(`openmausbot-wechat-ilink CLI

Usage:
  openmausbot-wechat-ilink <command> [options]

Commands:
  login                 Start QR login and wait for WeChat confirmation
  status [--verify]     Show saved connection, cursor, thread, and bridge status
  send --text "..."     Send a text message (--to <userId> optional)
  send-file --file <p>  Encrypt & send an image/file (--to <userId> optional)
  mcp                   Run MCP server over stdio (for OpenMausBot Plugins -> MCP servers)
  mcp-http              Run MCP server over Streamable HTTP (WECHAT_MCP_HTTP_HOST/PORT/TOKEN)
  bridge                Run bidirectional WeChat iLink <-> OpenMausBot Bot API bridge
  logout                Clear saved local credentials and state

Options:
  --env <path>          Load a specific .env file before reading config
  --state-dir <path>    Override WECHAT_ILINK_STATE_DIR
`);
}

function createRuntime(flags) {
  if (typeof flags.env === 'string') {
    loadDotEnvFile(path.resolve(flags.env));
  } else {
    loadDotEnvFile();
  }
  const config = loadConfig({
    ...(typeof flags['state-dir'] === 'string' ? { stateDir: flags['state-dir'] } : {}),
  });
  const store = new StateStore(config.stateDir);
  const stderrLogger = {
    info: (...args) => console.error(...args),
    warn: (...args) => console.error(...args),
    error: (...args) => console.error(...args),
  };
  const client = new IlinkClient(config, { logger: stderrLogger });
  const session = new IlinkSessionManager({ config, store, client, logger: stderrLogger });
  return { config, store, session, logger: stderrLogger };
}

async function runLogin(session) {
  const started = await session.startLogin();
  console.log(`Login ID: ${started.loginId}`);
  if (started.qrImagePath) {
    console.log(`QR Image saved: ${started.qrImagePath}`);
  }
  console.log(`QR Content: ${started.qrContent}`);
  if (started.qrAscii) {
    console.log('\n' + started.qrAscii);
  }
  console.log('Waiting for WeChat scan & confirmation...');

  let lastStatus = '';
  while (true) {
    const res = await session.checkLoginStatus(started.loginId, { timeoutMs: 35_000 });
    if (res.status !== lastStatus) {
      lastStatus = res.status;
      if (res.status === 'scanned') console.log('QR scanned! Please confirm on your phone.');
    }
    if (res.status === 'confirmed') {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      return;
    }
    if (res.status === 'expired') {
      console.error('QR code expired before confirmation.');
      process.exitCode = 1;
      return;
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const { config, store, session, logger } = createRuntime(flags);

  if (command === 'mcp') {
    await startStdioMcpServer({ session, store });
    return;
  }

  if (command === 'mcp-http') {
    const srv = await startHttpMcpServer({ config, session, store, logger });
    console.error(`[mcp-http] Listening on ${srv.endpointUrl}`);
    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  if (command === 'login') {
    await runLogin(session);
    return;
  }

  if (command === 'status') {
    const status = await session.getConnectionStatus({ verifyRemote: Boolean(flags.verify) });
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (command === 'send') {
    const text = typeof flags.text === 'string' ? flags.text : '';
    if (!text) {
      console.error('Missing --text "..."');
      process.exitCode = 1;
      return;
    }
    const res = await session.sendText({
      toUserId: typeof flags.to === 'string' ? flags.to : undefined,
      text,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'send-file') {
    const file = typeof flags.file === 'string' ? flags.file : '';
    if (!file || !fs.existsSync(file)) {
      console.error('Missing or unreadable --file <path>');
      process.exitCode = 1;
      return;
    }
    const bytes = fs.readFileSync(file);
    const res = await session.sendMedia({
      toUserId: typeof flags.to === 'string' ? flags.to : undefined,
      bytes,
      fileName: path.basename(file),
      kind: typeof flags.kind === 'string' ? flags.kind : 'auto',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'bridge') {
    const controller = new AbortController();
    const stop = () => {
      console.error('[bridge] Shutting down...');
      controller.abort();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    const bridge = new WeChatBotBridge({ config, store, session, logger });
    console.error(`[bridge] Starting WeChat iLink <-> OpenMausBot bridge (botId=${config.openmausbot.botId})`);
    await bridge.start({
      signal: controller.signal,
      onStatus: (st) => {
        console.error(`[bridge] status=${st.state}${st.error ? ` error=${st.error}` : ''}`);
      },
    });
    return;
  }

  if (command === 'logout') {
    console.log(JSON.stringify(session.logout(), null, 2));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
