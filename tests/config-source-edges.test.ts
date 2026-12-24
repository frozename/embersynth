import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Mock } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { resolveConfigPath } from '../src/config/loader.js';
import { ConfigWatcher } from '../src/config/watcher.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { setLogLevel } from '../src/logger/index.js';
import { buildEmbersynthMcpServer } from '../src/mcp/index.js';

// Pins how a config file is found when nobody names one, and what the @embersynth/mcp
// server does when there is no file at all or EMBERSYNTH_CONFIG is set but empty. Also pins
// the ConfigWatcher's error listener. Each test runs in its own temp working directory with
// its own audit and evidence paths; the MCP server runs over the SDK's InMemoryTransport.

let workDir = '';
let auditDir = '';
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

function configYaml(nodeIds: string[]): string {
  return stringifyYaml({
    server: { host: '127.0.0.1', port: 7777 },
    nodes: nodeIds.map((id, i) => ({
      id,
      label: id,
      endpoint: 'http://127.0.0.1:61999',
      enabled: true,
      capabilities: ['reasoning'],
      tags: [],
      providerType: 'openai-compatible',
      modelId: 'default',
      priority: i + 1,
    })),
    profiles: [{ id: 'auto', label: 'Automatic' }],
    syntheticModels: { 'fusion-auto': 'auto' },
  });
}

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'embersynth-config-source-')));
  auditDir = mkdtempSync(join(tmpdir(), 'embersynth-config-source-audit-'));
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv, {
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    EMBERSYNTH_EVIDENCE_PATH: join(workDir, 'evidence.jsonl'),
  });
  delete process.env.EMBERSYNTH_CONFIG;
  process.chdir(workDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv);
  rmSync(workDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

async function connected(): Promise<Client> {
  const server = buildEmbersynthMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function textOf(result: ToolResult): string {
  return result.content?.[0]?.text ?? '';
}

async function callJson<T>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await call(client, name, args);
  expect(result.isError).not.toBe(true);
  return JSON.parse(textOf(result)) as T;
}

interface Shown {
  path: string | null;
  config: { nodes: Array<{ id: string }> };
}

interface Reloaded {
  ok: boolean;
  path: string;
  diff: { nodes: { added: string[]; removed: string[] } };
}

function auditFileCount(): number {
  return readdirSync(auditDir).length;
}

// Mutations caught:
//  - search order shuffled (e.g. './config/embersynth.yaml' before './embersynth.yaml')
//    -> the precedence tests fail.
//  - an explicit path that does not exist falls through to the search
//    (`if (configPath) return existsSync(configPath) ? configPath : undefined` ->
//    `if (configPath && existsSync(configPath)) return configPath`) -> the explicit-miss test fails.
describe('resolveConfigPath search', () => {
  test('with no files it returns undefined', () => {
    expect(resolveConfigPath()).toBeUndefined();
  });

  test('./embersynth.yaml wins over ./embersynth.yml and both config/ files', () => {
    mkdirSync('config');
    for (const p of ['embersynth.yaml', 'embersynth.yml', 'config/embersynth.yaml', 'config/embersynth.yml']) {
      writeFileSync(p, configYaml(['x']));
    }
    expect(resolveConfigPath()).toBe('./embersynth.yaml');
  });

  test('./embersynth.yml wins over the config/ files', () => {
    mkdirSync('config');
    for (const p of ['embersynth.yml', 'config/embersynth.yaml', 'config/embersynth.yml']) {
      writeFileSync(p, configYaml(['x']));
    }
    expect(resolveConfigPath()).toBe('./embersynth.yml');
  });

  test('./config/embersynth.yaml wins over ./config/embersynth.yml, which is the last resort', () => {
    mkdirSync('config');
    writeFileSync('config/embersynth.yml', configYaml(['x']));
    expect(resolveConfigPath()).toBe('./config/embersynth.yml');
    writeFileSync('config/embersynth.yaml', configYaml(['x']));
    expect(resolveConfigPath()).toBe('./config/embersynth.yaml');
  });

  test('an explicit path that does not exist is undefined, even when the search would find a file', () => {
    writeFileSync('embersynth.yaml', configYaml(['x']));
    expect(resolveConfigPath(join(workDir, 'missing.yaml'))).toBeUndefined();
  });
});

// Mutations caught:
//  - drop the `if (!path) throw ...` guard in embersynth.reload -> loadConfig(undefined) loads
//    the defaults, the reload answers ok and the no-file tests fail.
//  - `return toTextContent({ path: path ?? null, ... })` -> `{ path, ... }` -> path is missing
//    instead of null.
describe('@embersynth/mcp with no config file anywhere', () => {
  test('config.show reports a null path and the built-in default config', async () => {
    const client = await connected();
    const shown = await callJson<Shown>(client, 'embersynth.config.show');

    expect(shown.path).toBeNull();
    expect(shown.config.nodes.map((n) => n.id)).toEqual(DEFAULT_CONFIG.nodes.map((n) => n.id));
  });

  for (const dryRun of [true, false]) {
    test(`reload with dryRun:${dryRun} is an MCP error that says how to provide a config, and writes no audit`, async () => {
      const client = await connected();
      await call(client, 'embersynth.nodes.list');
      const auditsBefore = auditFileCount();

      const result = await call(client, 'embersynth.reload', { dryRun });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(
        'No embersynth.yaml found. Set $EMBERSYNTH_CONFIG or add a config at the default search path.',
      );
      expect(auditFileCount()).toBe(auditsBefore);
      const listed = await callJson<{ nodes: Array<{ id: string }> }>(client, 'embersynth.nodes.list');
      expect(listed.nodes.map((n) => n.id)).toEqual(DEFAULT_CONFIG.nodes.map((n) => n.id));
    });
  }

  test('a file created after startup is found by the next reload and swapped in', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync('embersynth.yaml', configYaml(['late']));

    const reloaded = await callJson<Reloaded>(client, 'embersynth.reload', { dryRun: false });

    expect(reloaded.ok).toBe(true);
    expect(reloaded.path).toBe('./embersynth.yaml');
    expect(reloaded.diff.nodes.added).toEqual(['late']);
    const shown = await callJson<Shown>(client, 'embersynth.config.show');
    expect(shown.path).toBe('./embersynth.yaml');
    expect(shown.config.nodes.map((n) => n.id)).toEqual(['late']);
  });
});

// Mutation caught: `opts?.configPath ?? process.env.EMBERSYNTH_CONFIG` taken as is (an empty
// string stays the live path) -> config.show reports "" and reload refuses with "No
// embersynth.yaml found" although the search loaded ./embersynth.yaml.
describe('@embersynth/mcp with EMBERSYNTH_CONFIG set but empty', () => {
  for (const value of ['', '   ']) {
    test(`EMBERSYNTH_CONFIG=${JSON.stringify(value)} counts as unset: the search finds the file and reload rereads it`, async () => {
      process.env.EMBERSYNTH_CONFIG = value;
      writeFileSync('embersynth.yaml', configYaml(['first']));
      const client = await connected();

      const shown = await callJson<Shown>(client, 'embersynth.config.show');
      expect(shown.path).toBe('./embersynth.yaml');
      expect(shown.config.nodes.map((n) => n.id)).toEqual(['first']);

      writeFileSync('embersynth.yaml', configYaml(['second']));
      const reloaded = await callJson<Reloaded>(client, 'embersynth.reload', { dryRun: true });
      expect(reloaded.path).toBe('./embersynth.yaml');
      expect(reloaded.diff.nodes).toMatchObject({ added: ['second'], removed: ['first'] });
    });
  }
});

// Mutation caught: drop `this.watcher.on('error', ...)` -> the emitted error has no listener
// and throws out of emit(), and nothing is logged.
describe('ConfigWatcher error listener', () => {
  let errorSpy: Mock<typeof console.error>;

  beforeEach(() => {
    setLogLevel('info');
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    (console.log as unknown as Mock<typeof console.log>).mockRestore();
  });

  test('a watcher error is logged as a structured error line and does not throw', () => {
    writeFileSync('embersynth.yaml', configYaml(['x']));
    const watcher = new ConfigWatcher(join(workDir, 'embersynth.yaml'), () => {});
    watcher.start();
    try {
      const inner = (watcher as unknown as { watcher: { emit(event: string, err: Error): boolean } }).watcher;
      expect(() => inner.emit('error', new Error('watch handle lost'))).not.toThrow();

      const lines = errorSpy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', msg: 'config watcher error', error: 'watch handle lost' }),
      );
    } finally {
      watcher.stop();
    }
  });
});
