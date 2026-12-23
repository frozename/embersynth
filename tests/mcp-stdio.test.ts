import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

/**
 * End-to-end check of the `bin/embersynth-mcp.ts` entrypoint: spawn it
 * as a subprocess, speak MCP over its stdin/stdout with the SDK's own
 * stdio client, then close the client and confirm the process exits.
 * The in-memory smoke test covers the tool handlers; this one covers
 * the stdio transport wiring that real MCP clients use.
 */

const BIN = resolve(import.meta.dir, '..', 'bin', 'embersynth-mcp.ts');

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

let runtimeDir = '';
let auditDir = '';
let configPath = '';

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-stdio-'));
  auditDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-stdio-audit-'));
  configPath = join(runtimeDir, 'embersynth.yaml');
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

afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

describe('bin/embersynth-mcp.ts over stdio', () => {
  test('starts, lists its tools, answers a call, and exits when the client closes', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      cwd: runtimeDir,
      env: {
        LLAMACTL_MCP_AUDIT_DIR: auditDir,
        EMBERSYNTH_CONFIG: configPath,
        EMBERSYNTH_EVIDENCE_PATH: join(runtimeDir, 'evidence.jsonl'),
      },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    const exited = new Promise<void>((resolveExit) => {
      client.onclose = () => resolveExit();
    });

    await client.connect(transport);
    expect(transport.pid).toBeGreaterThan(0);

    const list = await client.listTools();
    expect(list.tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);

    const result = (await client.callTool({
      name: 'embersynth.synthetic.list',
      arguments: {},
    })) as { content?: Array<{ type: string; text: string }> };
    const parsed = JSON.parse(result.content?.[0]?.text ?? '{}') as {
      syntheticModels?: Record<string, string>;
    };
    // Built-in defaults are merged in, so look for the fixture's own entry:
    // it proves the subprocess loaded the config named by EMBERSYNTH_CONFIG.
    expect(parsed.syntheticModels?.['fusion-stdio-probe']).toBe('auto');
    expect(readdirSync(auditDir).some((f) => f.startsWith('embersynth-'))).toBe(true);

    await client.close();
    await exited;
    expect(transport.pid).toBeNull();
    expect(stderr).toContain('embersynth-mcp: ready (stdio)');
  }, 15_000);
});
