import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createWeChatMcpServer } from './tools.js';

/**
 * Start the WeChat iLink MCP server over stdio.
 * Keeps stdout exclusively for MCP JSON-RPC frames.
 */
export async function startStdioMcpServer({ session, store, serverInfo } = {}) {
  const server = createWeChatMcpServer({ session, store, serverInfo });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return { server, transport };
}
