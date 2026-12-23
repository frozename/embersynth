import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';
import { createServer, type CreateServerOptions } from '../src/api/server.js';
import { registerAdapter, resetAdapters } from '../src/adapters/index.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import type { ReloadResult } from '../src/config/reload.js';
import { NodeRegistry } from '../src/registry/registry.js';
import type { TraceEvent } from '../src/tracing/store.js';
import type {
  AdapterRequest,
  AdapterResponse,
  EmberSynthConfig,
  HealthStatus,
  NodeDefinition,
  ProviderAdapter,
} from '../src/types/index.js';

// #22: pin the request dispatch of createServer (src/api/server.ts): the CORS
// preflight answer, the /health and / body, the 404 for unknown paths and
// method mismatches, the trace id header and its lookup through /v1/traces,
// the /config/reload status mapping and the catch-all 500. Each test serves on
// port 0 on the loopback interface; the only node uses an in-process adapter.

type ErrorBody = { error: { message: string; type: string } };

/** Answers every chat request with `pong` and reports itself healthy. */
class PongAdapter implements ProviderAdapter {
  readonly type = 'server-pong';

  async sendRequest(_node: NodeDefinition, _request: AdapterRequest): Promise<AdapterResponse> {
    return { content: 'pong', finishReason: 'stop' };
  }

  async checkHealth(node: NodeDefinition): Promise<HealthStatus> {
    return { nodeId: node.id, state: 'healthy', consecutiveFailures: 0 };
  }
}

function makeNode(id: string, enabled = true): NodeDefinition {
  return {
    id,
    label: id,
    endpoint: 'http://127.0.0.1:9',
    transport: 'http',
    enabled,
    capabilities: ['reasoning'],
    tags: [],
    auth: { type: 'none' },
    health: {},
    timeout: {},
    priority: 1,
    providerType: 'server-pong',
  };
}

const nodes = [makeNode('pong-a'), makeNode('pong-b'), makeNode('pong-off', false)];

function makeConfig(): EmberSynthConfig {
  return {
    ...DEFAULT_CONFIG,
    server: { host: '127.0.0.1', port: 0 },
    nodes,
    policy: { ...DEFAULT_CONFIG.policy, maxRetries: 0 },
  };
}

const reloadFailure: ReloadResult = {
  ok: false,
  configPath: 'embersynth.yaml',
  nodesBefore: 3,
  nodesAfter: 3,
  profilesBefore: 4,
  profilesAfter: 4,
  added: [],
  removed: [],
  error: 'Config file not found: embersynth.yaml',
};

let tempDir = '';
let previousEvidencePath: string | undefined;
let server: ReturnType<typeof createServer> | null = null;

/** Starts a server over `nodes` and returns its base URL; afterEach stops it. */
function serve(opts: CreateServerOptions = {}): string {
  const registry = new NodeRegistry();
  registry.load(nodes);
  server = createServer(makeConfig(), registry, opts);
  return `http://127.0.0.1:${server.port}`;
}

function traceIdOf(res: Response): string {
  const traceId = res.headers.get('X-EmberSynth-Trace-Id');
  if (traceId === null) throw new Error('response has no X-EmberSynth-Trace-Id header');
  return traceId;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'embersynth-server-'));
  previousEvidencePath = process.env.EMBERSYNTH_EVIDENCE_PATH;
  process.env.EMBERSYNTH_EVIDENCE_PATH = join(tempDir, 'evidence.jsonl');
  registerAdapter(new PongAdapter());
});

afterEach(() => {
  server?.stop(true);
  server = null;
  resetAdapters();
  if (previousEvidencePath === undefined) {
    delete process.env.EMBERSYNTH_EVIDENCE_PATH;
  } else {
    process.env.EMBERSYNTH_EVIDENCE_PATH = previousEvidencePath;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('createServer CORS preflight', () => {
  test('answers OPTIONS with an empty 200 and the CORS headers', async () => {
    const base = serve();

    for (const path of ['/v1/chat/completions', '/v1/embeddings', '/v1/responses']) {
      const res = await fetch(`${base}${path}`, { method: 'OPTIONS' });

      expect({ path, status: res.status, body: await res.text() }).toEqual({ path, status: 200, body: '' });
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
      expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization');
      expect(traceIdOf(res)).toMatch(/^trace-/);
    }
  });

  test('does not call onReload for an OPTIONS /config/reload', async () => {
    let calls = 0;
    const base = serve({
      onReload: () => {
        calls++;
        return reloadFailure;
      },
    });

    const res = await fetch(`${base}/config/reload`, { method: 'OPTIONS' });

    expect(res.status).toBe(200);
    expect(calls).toBe(0);
  });
});

describe('createServer health and not-found routes', () => {
  test('GET /health and GET / report the service, package version and node counts', async () => {
    const base = serve();

    for (const path of ['/health', '/']) {
      const res = await fetch(`${base}${path}`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'ok',
        service: 'embersynth',
        version: pkg.version,
        nodes: { total: 3, enabled: 2 },
      });
    }
  });

  test('an unknown path returns the 404 not-found body with a trace id', async () => {
    const base = serve();

    const res = await fetch(`${base}/v2/chat/completions`, { method: 'POST', body: '{}' });

    expect(res.status).toBe(404);
    expect((await res.json()) as ErrorBody).toEqual({
      error: { message: 'Not found', type: 'invalid_request_error' },
    });
    expect(traceIdOf(res)).toMatch(/^trace-/);
  });

  test('a known path with the wrong method returns 404', async () => {
    const base = serve();
    const cases: Array<[string, string]> = [
      ['GET', '/v1/chat/completions'],
      ['GET', '/v1/embeddings'],
      ['GET', '/v1/responses'],
      ['GET', '/config/reload'],
      ['POST', '/v1/models'],
      ['POST', '/health'],
      ['POST', '/metrics'],
      ['DELETE', '/v1/traces'],
    ];

    for (const [method, path] of cases) {
      const res = await fetch(`${base}${path}`, { method });
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
    }
  });
});

describe('createServer trace ids', () => {
  test('gives every response its own trace id', async () => {
    const base = serve();

    const first = traceIdOf(await fetch(`${base}/health`));
    const second = traceIdOf(await fetch(`${base}/health`));

    expect(first).not.toBe(second);
  });

  test('a routed completion can be read back under its trace id from /v1/traces', async () => {
    const base = serve();

    const completion = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'fusion-auto', messages: [{ role: 'user', content: 'ping' }] }),
    });
    expect(completion.status).toBe(200);
    const traceId = traceIdOf(completion);

    const traceRes = await fetch(`${base}/v1/traces/${traceId}`);
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as { traceId: string; events: TraceEvent[] };
    expect(trace.traceId).toBe(traceId);
    expect(trace.events.map((e) => e.phase)).toEqual(['classify', 'plan', 'execute-complete']);
    expect(trace.events.every((e) => e.traceId === traceId)).toBe(true);

    const listRes = await fetch(`${base}/v1/traces`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { traces: Array<{ traceId: string; eventCount: number }> };
    expect(list.traces.map((t) => ({ traceId: t.traceId, eventCount: t.eventCount }))).toEqual([
      { traceId, eventCount: 3 },
    ]);
  });

  test('GET /v1/traces/<id> passes the id after the prefix to the trace lookup', async () => {
    const base = serve();

    const res = await fetch(`${base}/v1/traces/trace-missing`);

    expect(res.status).toBe(404);
    expect((await res.json()) as ErrorBody).toEqual({
      error: { message: 'Trace "trace-missing" not found', type: 'not_found' },
    });
  });
});

describe('createServer POST /config/reload status mapping', () => {
  test('a failed reload returns 500 with the reload result and an ISO timestamp', async () => {
    const base = serve({ onReload: () => reloadFailure });

    const res = await fetch(`${base}/config/reload`, { method: 'POST' });

    expect(res.status).toBe(500);
    const body = (await res.json()) as ReloadResult & { timestamp: string };
    const { timestamp, ...result } = body;
    expect(result).toEqual(reloadFailure);
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
  });

  test('a successful reload returns 200 with every reload field', async () => {
    const success: ReloadResult = {
      ok: true,
      configPath: 'embersynth.yaml',
      nodesBefore: 3,
      nodesAfter: 4,
      profilesBefore: 4,
      profilesAfter: 5,
      added: ['pong-c'],
      removed: [],
    };
    const base = serve({ onReload: () => success });

    const res = await fetch(`${base}/config/reload`, { method: 'POST' });

    expect(res.status).toBe(200);
    const { timestamp, ...result } = (await res.json()) as ReloadResult & { timestamp: string };
    expect(result).toEqual(success);
    expect(typeof timestamp).toBe('string');
  });

  test('a throwing onReload becomes the generic 500 server_error with a trace id', async () => {
    const base = serve({
      onReload: () => {
        throw new Error('reload exploded');
      },
    });

    const res = await fetch(`${base}/config/reload`, { method: 'POST' });

    expect(res.status).toBe(500);
    expect((await res.json()) as ErrorBody).toEqual({
      error: { message: 'Internal server error', type: 'server_error' },
    });
    expect(traceIdOf(res)).toMatch(/^trace-/);
  });
});
