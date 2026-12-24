import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AdapterRequest,
  AdapterResponse,
  EmberSynthConfig,
  HealthStatus,
  NodeDefinition,
  ProviderAdapter,
} from '../src/types/index.js';
import { registerAdapter, resetAdapters } from '../src/adapters/index.js';
import { handleCompletions } from '../src/api/completions.js';
import { handleResponses } from '../src/api/responses.js';
import { DEFAULT_POLICY, DEFAULT_PROFILES, SYNTHETIC_MODEL_MAP } from '../src/config/defaults.js';
import { NodeRegistry } from '../src/registry/registry.js';

// #22: pin how /v1/responses and streaming /v1/chat/completions turn a body
// they cannot use, or a router failure, into an HTTP error response.

/** Counts calls; replies with a fixed answer, or throws when `fail` is set. */
class RouteFailureAdapter implements ProviderAdapter {
  readonly type = 'route-failure-fake';
  calls = 0;
  fail = false;

  async sendRequest(_node: NodeDefinition, _request: AdapterRequest): Promise<AdapterResponse> {
    this.calls += 1;
    if (this.fail) throw new Error('upstream refused');
    return { content: 'ok', finishReason: 'stop' };
  }

  async *sendStreamingRequest(_node: NodeDefinition, _request: AdapterRequest): AsyncGenerator<string> {
    this.calls += 1;
    yield 'ok';
  }

  async checkHealth(node: NodeDefinition): Promise<HealthStatus> {
    return { nodeId: node.id, state: 'healthy', consecutiveFailures: 0 };
  }
}

interface ErrorOutcome {
  status: number;
  body: { error: Record<string, unknown> };
}

let tempDir = '';
let previousEvidencePath: string | undefined;
let adapter: RouteFailureAdapter;

function makeNode(capabilities: NodeDefinition['capabilities']): NodeDefinition {
  return {
    id: 'route-failure-1',
    label: 'Route failure fake node',
    endpoint: 'http://127.0.0.1:9',
    transport: 'http',
    enabled: true,
    capabilities,
    tags: ['local'],
    auth: { type: 'none' },
    health: {},
    timeout: {},
    priority: 10,
    providerType: 'route-failure-fake',
  };
}

/** A config and registry holding one node with `capabilities`; no retries, no delay. */
function makeSetup(capabilities: NodeDefinition['capabilities'] = ['reasoning']): {
  config: EmberSynthConfig;
  registry: NodeRegistry;
} {
  const node = makeNode(capabilities);
  const registry = new NodeRegistry();
  registry.load([node]);
  return {
    config: {
      server: { host: '127.0.0.1', port: 0 },
      nodes: [node],
      profiles: DEFAULT_PROFILES,
      policy: { ...DEFAULT_POLICY, requireHealthy: false, maxRetries: 0, retryDelayMs: 0, fallbackEnabled: false },
      syntheticModels: SYNTHETIC_MODEL_MAP,
    },
    registry,
  };
}

function rawRequest(path: string, body: string): Request {
  return new Request(`http://x${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

async function readError(res: Response): Promise<ErrorOutcome> {
  return { status: res.status, body: (await res.json()) as ErrorOutcome['body'] };
}

async function responses(body: string, capabilities?: NodeDefinition['capabilities']): Promise<ErrorOutcome> {
  const { config, registry } = makeSetup(capabilities);
  return readError(await handleResponses(rawRequest('/v1/responses', body), config, registry));
}

async function streamingCompletions(
  payload: Record<string, unknown>,
  capabilities?: NodeDefinition['capabilities'],
): Promise<ErrorOutcome> {
  const { config, registry } = makeSetup(capabilities);
  const req = rawRequest('/v1/chat/completions', JSON.stringify({ stream: true, ...payload }));
  return readError(await handleCompletions(req, config, registry));
}

const userMessages = [{ role: 'user', content: 'hi' }];

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'embersynth-route-failure-'));
  previousEvidencePath = process.env.EMBERSYNTH_EVIDENCE_PATH;
  process.env.EMBERSYNTH_EVIDENCE_PATH = join(tempDir, 'evidence.jsonl');
  adapter = new RouteFailureAdapter();
  registerAdapter(adapter);
});

afterEach(() => {
  resetAdapters();
  if (previousEvidencePath === undefined) {
    delete process.env.EMBERSYNTH_EVIDENCE_PATH;
  } else {
    process.env.EMBERSYNTH_EVIDENCE_PATH = previousEvidencePath;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('handleResponses body rejection (#22)', () => {
  test('an unparseable body is a 400 invalid_request_error', async () => {
    const outcome = await responses('{not json');
    expect(outcome).toEqual({
      status: 400,
      body: { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } },
    });
    expect(adapter.calls).toBe(0);
  });

  test('a missing model is a 400 invalid_request_error checked before input', async () => {
    const outcome = await responses(JSON.stringify({}));
    expect(outcome).toEqual({
      status: 400,
      body: { error: { message: 'Missing required field: model', type: 'invalid_request_error' } },
    });
    expect(adapter.calls).toBe(0);
  });
});

describe('handleResponses router failure mapping (#22)', () => {
  for (const stream of [false, true]) {
    const mode = stream ? 'streaming' : 'non-streaming';

    test(`${mode}: an unknown model is a 400 api_error naming the model`, async () => {
      const outcome = await responses(JSON.stringify({ model: 'no-such-model', input: 'hi', stream }));
      expect(outcome.status).toBe(400);
      expect(outcome.body.error.type).toBe('api_error');
      expect(String(outcome.body.error.message)).toStartWith('Unknown model "no-such-model". Available: ');
      expect(adapter.calls).toBe(0);
    });

    test(`${mode}: no node for a required capability is a 503 api_error without detail`, async () => {
      const outcome = await responses(JSON.stringify({ model: 'fusion-auto', input: 'hi', stream }), ['embedding']);
      expect(outcome).toEqual({
        status: 503,
        body: {
          error: {
            message: 'No healthy node for capabilities [reasoning] with profile "auto"',
            type: 'api_error',
          },
        },
      });
      expect(adapter.calls).toBe(0);
    });
  }

  test('non-streaming: a failing node is a 502 api_error carrying the stage failure', async () => {
    adapter.fail = true;
    const outcome = await responses(JSON.stringify({ model: 'fusion-auto', input: 'hi' }));
    expect(outcome.status).toBe(502);
    expect(outcome.body.error.type).toBe('api_error');
    expect(String(outcome.body.error.message)).toStartWith('Stage 0 (reasoning) failed');
    expect(adapter.calls).toBe(1);
  });
});

describe('handleCompletions streaming router failure mapping (#22)', () => {
  test('an unknown model is a 400 api_error before any upstream call', async () => {
    const outcome = await streamingCompletions({ model: 'no-such-model', messages: userMessages });
    expect(outcome.status).toBe(400);
    expect(outcome.body.error.type).toBe('api_error');
    expect(String(outcome.body.error.message)).toStartWith('Unknown model "no-such-model". Available: ');
    expect(outcome.body.error).not.toHaveProperty('detail');
    expect(adapter.calls).toBe(0);
  });

  test('no node for a required capability is a 503 api_error that repeats the message as detail', async () => {
    const outcome = await streamingCompletions({ model: 'fusion-auto', messages: userMessages }, ['embedding']);
    const message = 'No healthy node for capabilities [reasoning] with profile "auto"';
    expect(outcome).toEqual({
      status: 503,
      body: { error: { message, type: 'api_error', detail: message } },
    });
    expect(adapter.calls).toBe(0);
  });

  test('a capability the profile cannot reach is a 422 api_error with detail', async () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ];
    const outcome = await streamingCompletions({ model: 'fusion-fast', messages });
    expect(outcome.status).toBe(422);
    expect(outcome.body.error.type).toBe('api_error');
    expect(outcome.body.error.detail).toBe(outcome.body.error.message);
    expect(String(outcome.body.error.message)).toContain('cannot satisfy required capabilities');
    expect(adapter.calls).toBe(0);
  });
});
