#!/usr/bin/env bun
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildEmbersynthMcpServer } from '../src/mcp/index.js';

/**
 * Stdio MCP server entry for embersynth. Claude Code, Claude Desktop,
 * and other clients spawn this as a subprocess and speak JSON-RPC
 * over stdin/stdout. Diagnostics go to stderr (stdout carries the
 * protocol).
 */

async function main(): Promise<void> {
  const server = buildEmbersynthMcpServer();
  const transport = new StdioServerTransport();
  // Most SDK errors (a malformed line, a failed send) are not fatal, so
  // report them and keep serving.
  server.server.onerror = (err) => {
    process.stderr.write(`embersynth-mcp: error ${err.message}\n`);
  };
  // Stdin EOF ends the process without closing the transport, and
  // nothing here closes it on purpose. A close therefore means the
  // transport gave up, for example when one message overflows the SDK's
  // 10 MiB stdio read buffer. Exit non-zero so supervisors see it.
  server.server.onclose = () => {
    process.stderr.write('embersynth-mcp: transport closed, exiting\n', () => process.exit(1));
  };
  await server.connect(transport);
  process.stderr.write('embersynth-mcp: ready (stdio)\n');
}

main().catch((err) => {
  process.stderr.write(`embersynth-mcp: fatal ${(err as Error).message}\n`);
  process.exit(1);
});
