import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { buildEmbersynthMcpServer } from '../src/mcp/index.js';

type BuildServerOptions = Parameters<typeof buildEmbersynthMcpServer>[0];

// Pins the parts of the @embersynth/mcp server (src/mcp/server.ts) that mcp-smoke does not
// reach: the field-level `changed` lists and the policy/server flags of the embersynth.reload
// diff, the registry rebuild on a wet reload, the failure paths that keep the last-good
// config, which config file the server reads, the auth redaction for header and none auth,
// and the "Available:" lists in the unknown-id errors. The server runs over the SDK's
// InMemoryTransport against tempdir YAML; audits land in a tempdir.

let runtimeDir = '';
let auditDir = '';
let configPath = '';
const originalEnv = { ...process.env };

interface FixtureNode {
  id: string;
  priority: number;
  enabled?: boolean;
  tags?: string[];
  auth?: Record<string, string>;
}

interface Fixture {
  server?: Record<string, unknown>;
  nodes?: FixtureNode[];
  profiles?: Array<Record<string, unknown>>;
  syntheticModels?: Record<string, string>;
  policy?: Record<string, unknown>;
}

const baseNodes: FixtureNode[] = [
  { id: 'near', priority: 1, tags: ['private'] },
  { id: 'far', priority: 9 },
];

const baseProfiles = [
  { id: 'auto', label: 'Automatic', preferLowerPriority: true },
  { id: 'review', label: 'Review' },
];

function configYaml(fixture: Fixture = {}): string {
  return stringifyYaml({
    server: fixture.server ?? { host: '127.0.0.1', port: 7777 },
    nodes: (fixture.nodes ?? baseNodes).map((n) => ({
      id: n.id,
      label: n.id,
      endpoint: 'http://127.0.0.1:61999',
      enabled: n.enabled ?? true,
      capabilities: ['reasoning'],
      tags: n.tags ?? [],
      providerType: 'openai-compatible',
      modelId: 'default',
      priority: n.priority,
      ...(n.auth ? { auth: n.auth } : {}),
    })),
    profiles: fixture.profiles ?? baseProfiles,
    syntheticModels: fixture.syntheticModels ?? { 'fusion-auto': 'auto', 'fusion-review': 'review' },
    policy: fixture.policy ?? { maxRetries: 1 },
  });
}

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-reload-'));
  auditDir = mkdtempSync(join(tmpdir(), 'embersynth-mcp-reload-audit-'));
  configPath = join(runtimeDir, 'live.yaml');
  writeFileSync(configPath, configYaml());
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv, {
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    EMBERSYNTH_CONFIG: configPath,
    EMBERSYNTH_EVIDENCE_PATH: join(runtimeDir, 'evidence.jsonl'),
  });
});

afterEach(() => {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

async function connected(opts?: BuildServerOptions): Promise<Client> {
  const server = buildEmbersynthMcpServer(opts);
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

function reloadAudits(): Array<Record<string, unknown>> {
  if (!existsSync(auditDir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith('embersynth-'))) {
    for (const line of readFileSync(join(auditDir, f), 'utf8').trim().split('\n')) {
      if (!line) continue;
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.tool === 'embersynth.reload') out.push(record);
    }
  }
  return out;
}

interface ReloadReply {
  ok: boolean;
  dryRun: boolean;
  path: string;
  diff: {
    nodes: { added: string[]; removed: string[]; changed: string[] };
    profiles: { added: string[]; removed: string[]; changed: string[] };
    syntheticModels: { added: string[]; removed: string[]; changed: string[] };
    policy: { changed: boolean };
    server: { changed: boolean };
  };
}

const noListChanges = { added: [], removed: [], changed: [] };

async function winnerOf(client: Client): Promise<string | undefined> {
  const simulated = await callJson<{ ok: boolean; winner?: { nodeId: string } }>(client, 'embersynth.route.simulate', {
    request: { model: 'fusion-auto', messages: [{ role: 'user', content: 'Hello there.' }] },
  });
  expect(simulated.ok).toBe(true);
  return simulated.winner?.nodeId;
}

describe('embersynth.reload diff', () => {
  test('an unchanged file gives empty lists and unchanged policy and server', async () => {
    const client = await connected();

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: true });

    expect(reply.ok).toBe(true);
    expect(reply.dryRun).toBe(true);
    expect(reply.path).toBe(configPath);
    expect(reply.diff).toEqual({
      nodes: noListChanges,
      profiles: noListChanges,
      syntheticModels: noListChanges,
      policy: { changed: false },
      server: { changed: false },
    });
  });

  test('edits to a kept node, profile and synthetic model are listed as changed, with policy and server flagged', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync(
      configPath,
      configYaml({
        server: { host: '127.0.0.1', port: 7788 },
        nodes: [{ id: 'near', priority: 2, tags: ['private'] }, { id: 'far', priority: 9 }],
        profiles: [baseProfiles[0]!, { id: 'review', label: 'Careful review' }],
        syntheticModels: { 'fusion-auto': 'auto', 'fusion-review': 'auto' },
        policy: { maxRetries: 4 },
      }),
    );

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: true });

    expect(reply.diff).toEqual({
      nodes: { added: [], removed: [], changed: ['near'] },
      profiles: { added: [], removed: [], changed: ['review'] },
      syntheticModels: { added: [], removed: [], changed: ['fusion-review'] },
      policy: { changed: true },
      server: { changed: true },
    });
  });

  test('a server-only edit flags server and leaves policy unchanged', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync(configPath, configYaml({ server: { host: '127.0.0.1', port: 7799 } }));

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: true });

    expect(reply.diff.server).toEqual({ changed: true });
    expect(reply.diff.policy).toEqual({ changed: false });
    expect(reply.diff.nodes).toEqual(noListChanges);
  });

  test('added and removed ids are not also listed as changed', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync(
      configPath,
      configYaml({
        nodes: [{ id: 'far', priority: 9 }, { id: 'extra', priority: 3 }],
        profiles: [baseProfiles[0]!, { id: 'batch', label: 'Batch' }],
        syntheticModels: { 'fusion-auto': 'auto', 'fusion-batch': 'batch' },
      }),
    );

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: true });

    expect(reply.diff.nodes).toEqual({ added: ['extra'], removed: ['near'], changed: [] });
    expect(reply.diff.profiles).toEqual({ added: ['batch'], removed: ['review'], changed: [] });
    expect(reply.diff.syntheticModels).toEqual({ added: ['fusion-batch'], removed: ['fusion-review'], changed: [] });
  });
});

describe('embersynth.reload state', () => {
  test('a wet reload rebuilds the registry that route.simulate plans against', async () => {
    const client = await connected();
    expect(await winnerOf(client)).toBe('near');
    writeFileSync(configPath, configYaml({ nodes: [{ id: 'far', priority: 9 }] }));

    await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: true });
    expect(await winnerOf(client)).toBe('near');

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: false });
    expect(reply.dryRun).toBe(false);
    expect(reply.diff.nodes.removed).toEqual(['near']);
    expect(await winnerOf(client)).toBe('far');
  });

  test('the wet reload audit carries the path, the counts and the diff', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync(configPath, configYaml({ nodes: [{ id: 'far', priority: 9 }] }));

    const reply = await callJson<ReloadReply>(client, 'embersynth.reload', { dryRun: false });

    const audits = reloadAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.result).toEqual({ path: configPath, nodes: 1, profiles: 2, diff: reply.diff });
  });

  test('a file that no longer loads is an MCP error, and the last-good config keeps serving', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    writeFileSync(
      configPath,
      configYaml({ profiles: [{ id: 'auto', label: 'Automatic', allowDegradedNodes: 'maybe' }] }),
    );

    const result = await call(client, 'embersynth.reload', { dryRun: false });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      'reload failed: Profile "auto": allowDegradedNodes must be true or false, got "maybe"',
    );
    const listed = await callJson<{ nodes: Array<{ id: string }> }>(client, 'embersynth.nodes.list');
    expect(listed.nodes.map((n) => n.id)).toEqual(['near', 'far']);
    expect(await winnerOf(client)).toBe('near');
    expect(reloadAudits()).toHaveLength(0);
  });

  test('a removed config file fails the reload with the not-found message', async () => {
    const client = await connected();
    await call(client, 'embersynth.nodes.list');
    rmSync(configPath);

    const result = await call(client, 'embersynth.reload', { dryRun: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`reload failed: Config file not found: ${configPath}`);
  });
});

describe('@embersynth/mcp config source', () => {
  test('the configPath option wins over EMBERSYNTH_CONFIG', async () => {
    const otherPath = join(runtimeDir, 'other.yaml');
    writeFileSync(otherPath, configYaml({ nodes: [{ id: 'solo', priority: 4 }] }));
    const client = await connected({ configPath: otherPath });

    const shown = await callJson<{ path: string; config: { nodes: Array<{ id: string }> } }>(
      client,
      'embersynth.config.show',
    );

    expect(shown.path).toBe(otherPath);
    expect(shown.config.nodes.map((n) => n.id)).toEqual(['solo']);
  });

  test('config.show with a path reads that file and leaves the live config alone', async () => {
    const otherPath = join(runtimeDir, 'other.yaml');
    writeFileSync(otherPath, configYaml({ nodes: [{ id: 'solo', priority: 4 }] }));
    const client = await connected();
    await call(client, 'embersynth.nodes.list');

    const shown = await callJson<{ path: string; config: { nodes: Array<{ id: string }> } }>(
      client,
      'embersynth.config.show',
      { path: otherPath },
    );
    const live = await callJson<{ path: string; config: { nodes: Array<{ id: string }> } }>(
      client,
      'embersynth.config.show',
    );

    expect(shown.path).toBe(otherPath);
    expect(shown.config.nodes.map((n) => n.id)).toEqual(['solo']);
    expect(live.path).toBe(configPath);
    expect(live.config.nodes.map((n) => n.id)).toEqual(['near', 'far']);
  });
});

describe('@embersynth/mcp auth redaction', () => {
  const authNodes: FixtureNode[] = [
    { id: 'hdr', priority: 1, auth: { type: 'header', headerName: 'X-Api-Key', headerValue: 'key-4410' } },
    { id: 'open', priority: 2 },
  ];

  test('nodes.inspect reduces header auth to its type and leaves none auth as it is', async () => {
    writeFileSync(configPath, configYaml({ nodes: authNodes }));
    const client = await connected();

    const hdr = await callJson<{ node: { auth: Record<string, unknown> } }>(client, 'embersynth.nodes.inspect', { id: 'hdr' });
    const open = await callJson<{ node: { auth: Record<string, unknown> } }>(client, 'embersynth.nodes.inspect', { id: 'open' });

    expect(hdr.node.auth).toEqual({ type: 'header', tokenRef: '[redacted]' });
    expect(open.node.auth).toEqual({ type: 'none' });
  });

  test('config.show applies the same redaction to every node', async () => {
    writeFileSync(configPath, configYaml({ nodes: authNodes }));
    const client = await connected();

    const shown = await callJson<{ config: { nodes: Array<{ id: string; auth: Record<string, unknown> }> } }>(
      client,
      'embersynth.config.show',
    );

    expect(shown.config.nodes.map((n) => [n.id, n.auth])).toEqual([
      ['hdr', { type: 'header', tokenRef: '[redacted]' }],
      ['open', { type: 'none' }],
    ]);
    expect(JSON.stringify(shown)).not.toContain('key-4410');
    expect(JSON.stringify(shown)).not.toContain('X-Api-Key');
  });
});

describe('@embersynth/mcp unknown-id errors', () => {
  test('nodes.inspect names the unknown id and lists the configured ones', async () => {
    const client = await connected();

    const result = await call(client, 'embersynth.nodes.inspect', { id: 'ghost' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Unknown node id "ghost". Available: near, far');
  });

  test('with no nodes configured the list reads (none)', async () => {
    writeFileSync(configPath, configYaml({ nodes: [] }));
    const client = await connected();

    const result = await call(client, 'embersynth.nodes.inspect', { id: 'ghost' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Unknown node id "ghost". Available: (none)');
  });

  test('profiles.inspect names the unknown profile and lists the configured ones', async () => {
    const client = await connected();

    const result = await call(client, 'embersynth.profiles.inspect', { name: 'nightly' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Unknown profile "nightly". Available: auto, review');
  });
});
