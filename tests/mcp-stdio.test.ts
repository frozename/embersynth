import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Subprocess } from 'bun';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

/**
 * End-to-end check of the `bin/embersynth-mcp.ts` entrypoint: spawn it
 * as a subprocess, speak MCP over its stdin/stdout, then close stdin and
 * check how the process exits. The in-memory smoke test covers the tool
 * handlers; this one covers the stdio transport wiring that real MCP
 * clients use. The test spawns the bin itself instead of using the SDK's
 * StdioClientTransport, because that transport sends SIGTERM and then
 * SIGKILL on close, which would hide a server that never exits on EOF.
 */

const BIN = resolve(import.meta.dir, '..', 'bin', 'embersynth-mcp.ts');

const EXIT_WAIT_MS = 5_000;

const EXPECTED_TOOLS = [
  'embersynth.config.show',
  'embersynth.evidence.tail',
  'embersynth.health.all',
  'embersynth.nodes.inspect',
  'embersynth.nodes.list',
  'embersynth.profiles.inspect',
  'embersynth.profiles.list',
  'embersynth.reload',
  'embersynth.route.simulate',
  'embersynth.synthetic.list',
];

type McpChild = Subprocess<'pipe', 'pipe', 'pipe'>;

/** Client-side MCP transport over a spawned child's stdin and stdout. */
class ChildStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly readBuffer = new ReadBuffer();
  private closed = false;

  constructor(private readonly child: McpChild) {}

  async start(): Promise<void> {
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      for await (const chunk of this.child.stdout) {
        this.readBuffer.append(Buffer.from(chunk));
        for (let msg = this.readBuffer.readMessage(); msg !== null; msg = this.readBuffer.readMessage()) {
          this.onmessage?.(msg);
        }
      }
    } catch (err) {
      this.onerror?.(err as Error);
    } finally {
      // The server's stdout ended, so it is gone: fail pending requests
      // now instead of letting them run into the test timeout.
      this.markClosed();
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.child.stdin.write(serializeMessage(message));
    await this.child.stdin.flush();
  }

  async close(): Promise<void> {
    if (!this.closed) await this.child.stdin.end();
    this.markClosed();
  }
}

let runtimeDir = '';
let auditDir = '';
let configPath = '';
let children: McpChild[] = [];

function spawnMcp(): McpChild {
  const child = Bun.spawn([process.execPath, BIN], {
    cwd: runtimeDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: runtimeDir,
      LLAMACTL_MCP_AUDIT_DIR: auditDir,
      EMBERSYNTH_CONFIG: configPath,
      EMBERSYNTH_EVIDENCE_PATH: join(runtimeDir, 'evidence.jsonl'),
    },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  children.push(child);
  return child;
}

async function waitForExit(child: McpChild): Promise<'exited' | 'still running'> {
  return Promise.race([
    child.exited.then(() => 'exited' as const),
    Bun.sleep(EXIT_WAIT_MS).then(() => 'still running' as const),
  ]);
}

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-stdio-'));
  auditDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-stdio-audit-'));
  // Not a name on the default search path, so only EMBERSYNTH_CONFIG can
  // lead the server to it.
  configPath = join(runtimeDir, 'stdio-fixture.yaml');
  writeFileSync(
    configPath,
    stringifyYaml({
      server: { host: '127.0.0.1', port: 7777 },
      nodes: [
        {
          id: 'local',
          label: 'local',
          endpoint: 'http://127.0.0.1:61999/v1',
          transport: 'http',
          enabled: true,
          capabilities: ['reasoning'],
          tags: ['private'],
          providerType: 'openai-compatible',
          modelId: 'default',
          priority: 5,
        },
      ],
      profiles: [{ id: 'auto', label: 'Automatic' }],
      syntheticModels: { 'fusion-stdio-probe': 'auto' },
    }),
  );
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await child.exited;
  }
  children = [];
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

describe('bin/embersynth-mcp.ts over stdio', () => {
  test('starts, lists its tools, answers a call, and exits 0 on its own when stdin closes', async () => {
    const child = spawnMcp();
    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    try {
      await client.connect(new ChildStdioTransport(child));

      const list = await client.listTools();
      expect(list.tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);

      const result = (await client.callTool({
        name: 'embersynth.synthetic.list',
        arguments: {},
      })) as { content?: Array<{ type: string; text: string }> };
      const parsed = JSON.parse(result.content?.[0]?.text ?? '{}') as {
        syntheticModels?: Record<string, string>;
      };
      // Built-in defaults are merged in, so look for the fixture's own entry.
      expect(parsed.syntheticModels?.['fusion-stdio-probe']).toBe('auto');
      expect(readdirSync(auditDir).some((f) => f.startsWith('embersynth-'))).toBe(true);
    } finally {
      await client.close();
    }

    expect(await waitForExit(child)).toBe('exited');
    expect(child.signalCode).toBeNull();
    expect(child.exitCode).toBe(0);
    expect(await new Response(child.stderr).text()).toContain('embersynth-mcp: ready (stdio)');
  }, 15_000);

  // Since SDK 1.30.0 the server transport closes itself when one message
  // overflows its 10 MiB read buffer. Left alone, that is a silent exit 0.
  test('exits non-zero and says why when one message overflows the stdio read buffer', async () => {
    const child = spawnMcp();
    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    await client.connect(new ChildStdioTransport(child));

    const oversized = serializeMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'embersynth.route.simulate',
        arguments: { messages: [{ role: 'user', content: 'x'.repeat(11 * 1024 * 1024) }] },
      },
    });
    try {
      child.stdin.write(oversized);
      await child.stdin.flush();
    } catch {
      // The server stops reading once the cap is hit, so the tail of the
      // message may meet a closed pipe.
    }

    expect(await waitForExit(child)).toBe('exited');
    expect(child.signalCode).toBeNull();
    expect(child.exitCode).toBe(1);
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toContain('embersynth-mcp: error ReadBuffer exceeded maximum size of 10485760 bytes');
    expect(stderr).toContain('embersynth-mcp: transport closed, exiting');
  }, 15_000);

  test('reports a malformed line on stderr and keeps serving', async () => {
    const child = spawnMcp();
    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    try {
      await client.connect(new ChildStdioTransport(child));
      child.stdin.write('this is not json\n');
      await child.stdin.flush();

      const list = await client.listTools();
      expect(list.tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    } finally {
      await client.close();
    }

    expect(await waitForExit(child)).toBe('exited');
    expect(child.exitCode).toBe(0);
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toContain('embersynth-mcp: error ');
    expect(stderr).not.toContain('transport closed');
  }, 15_000);
});
