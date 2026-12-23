import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAdapter, resetAdapters } from '../src/adapters/index.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { NodeRegistry } from '../src/registry/registry.js';
import { planRoute, route, routeStreaming, type RouterError } from '../src/router/index.js';
import type { TraceContext } from '../src/tracing/context.js';
import type { TraceEvent } from '../src/tracing/store.js';
import type {
  AdapterRequest,
  AdapterResponse,
  ChatCompletionRequest,
  EmberSynthConfig,
  HealthStatus,
  NodeDefinition,
  ProviderAdapter,
  RoutingProfile,
} from '../src/types/index.js';

// #22: pin planRoute (src/router/index.ts), the plan-only routing behind the
// MCP embersynth.route.simulate tool: the priority-inverted candidate scores,
// the capability, tag and priority reasons, and a winner taken from the plan.
// Also pin that planRoute, route() and routeStreaming() map an unknown model,
// a capability gap and a missing node to the same 400 / 422 / 503 error, and
// that route() answers an execution failure with 502. The only adapter is an
// in-process fake that always fails; planning itself never calls it.

/** Fails every chat request, so execution reaches route()'s error path. */
class FailingAdapter implements ProviderAdapter {
  readonly type = 'plan-fail';
  calls = 0;

  async sendRequest(_node: NodeDefinition, _request: AdapterRequest): Promise<AdapterResponse> {
    this.calls++;
    throw new Error('plan-fail: upstream down');
  }

  async checkHealth(node: NodeDefinition): Promise<HealthStatus> {
    return { nodeId: node.id, state: 'healthy', consecutiveFailures: 0 };
  }
}

interface RecordedTrace {
  phase: TraceEvent['phase'];
  data: Record<string, unknown>;
}

function makeNode(id: string, overrides: Partial<NodeDefinition> = {}): NodeDefinition {
  return {
    id,
    label: id,
    endpoint: 'http://127.0.0.1:9',
    transport: 'http',
    enabled: true,
    capabilities: ['reasoning'],
    tags: [],
    auth: { type: 'none' },
    health: { unhealthyAfter: 1 },
    timeout: {},
    priority: 10,
    providerType: 'plan-fail',
    ...overrides,
  };
}

const lanProfile: RoutingProfile = { id: 'lan', label: 'LAN', requiredTags: ['local', 'private'] };

function makeConfig(nodes: NodeDefinition[]): EmberSynthConfig {
  return {
    ...DEFAULT_CONFIG,
    server: { host: '127.0.0.1', port: 0 },
    nodes,
    profiles: [...DEFAULT_CONFIG.profiles, lanProfile],
    policy: { ...DEFAULT_CONFIG.policy, maxRetries: 0 },
    syntheticModels: { ...DEFAULT_CONFIG.syntheticModels, 'fusion-lan': 'lan' },
  };
}

function registryOf(nodes: NodeDefinition[]): NodeRegistry {
  const registry = new NodeRegistry();
  registry.load(nodes);
  return registry;
}

function textRequest(model: string): ChatCompletionRequest {
  return { model, messages: [{ role: 'user', content: 'Hello there' }] };
}

function imageRequest(model: string): ChatCompletionRequest {
  return {
    model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this picture?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ],
  };
}

function makeTrace(events: RecordedTrace[]): TraceContext {
  return {
    traceId: 'trace-plan-route',
    record(phase: TraceEvent['phase'], data: Record<string, unknown>): void {
      events.push({ phase, data });
    },
  };
}

/** The error each of planRoute, route and routeStreaming returns for `request`. */
async function errorsFrom(
  request: ChatCompletionRequest,
  nodes: NodeDefinition[],
): Promise<{ planRoute: RouterError; route: RouterError; routeStreaming: RouterError }> {
  const config = makeConfig(nodes);
  const planned = planRoute(request, config, registryOf(nodes));
  const routed = await route(request, config, registryOf(nodes));
  const streamed = await routeStreaming({ ...request, stream: true }, config, registryOf(nodes));
  if (planned.ok || routed.ok || streamed.ok) {
    throw new Error('expected every router entry point to fail');
  }
  return { planRoute: planned.error, route: routed.error, routeStreaming: streamed.error };
}

let tempDir = '';
let previousEvidencePath: string | undefined;
let adapter: FailingAdapter;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'embersynth-plan-route-'));
  previousEvidencePath = process.env.EMBERSYNTH_EVIDENCE_PATH;
  process.env.EMBERSYNTH_EVIDENCE_PATH = join(tempDir, 'evidence.jsonl');
  adapter = new FailingAdapter();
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

describe('planRoute candidates', () => {
  test('scores enabled candidates as 1 - priority / (max priority + 1), best first', () => {
    const nodes = [
      makeNode('r9', { priority: 9 }),
      makeNode('r1', { priority: 1 }),
      makeNode('r5', { priority: 5 }),
      makeNode('r0-off', { priority: 0, enabled: false }),
      makeNode('embed', { priority: 2, capabilities: ['embedding'] }),
    ];

    const result = planRoute(textRequest('fusion-auto'), makeConfig(nodes), registryOf(nodes));

    if (!result.ok) throw new Error(`planRoute failed: ${result.error.message}`);
    expect(result.result.profileId).toBe('auto');
    expect(result.result.candidates).toEqual([
      { nodeId: 'r1', score: 0.9, reasons: ['capabilities:reasoning', 'priority:1'] },
      { nodeId: 'r5', score: 0.5, reasons: ['capabilities:reasoning', 'priority:5'] },
      { nodeId: 'r9', score: 0.1, reasons: ['capabilities:reasoning', 'priority:9'] },
    ]);
    expect(result.result.winner).toEqual({ nodeId: 'r1' });
    expect(result.result.plan?.stages.map((s) => s.nodeId)).toEqual(['r1']);
    expect(adapter.calls).toBe(0);
  });

  test('rounds scores to four decimals', () => {
    const nodes = [makeNode('p1', { priority: 1 }), makeNode('p5', { priority: 5 })];

    const result = planRoute(textRequest('fusion-auto'), makeConfig(nodes), registryOf(nodes));

    if (!result.ok) throw new Error(`planRoute failed: ${result.error.message}`);
    expect(result.result.candidates.map((c) => [c.nodeId, c.score])).toEqual([
      ['p1', 0.8333],
      ['p5', 0.1667],
    ]);
  });

  test('drops nodes without the required tags and lists the matched tags in profile order', () => {
    const nodes = [
      makeNode('lan-2', { priority: 2, tags: ['private', 'gpu', 'local'] }),
      makeNode('lan-4', { priority: 4, tags: ['local', 'private'] }),
      makeNode('public-1', { priority: 1, tags: ['local'] }),
    ];

    const result = planRoute(textRequest('fusion-lan'), makeConfig(nodes), registryOf(nodes));

    if (!result.ok) throw new Error(`planRoute failed: ${result.error.message}`);
    expect(result.result.profileId).toBe('lan');
    expect(result.result.candidates).toEqual([
      { nodeId: 'lan-2', score: 0.6, reasons: ['capabilities:reasoning', 'tags:local,private', 'priority:2'] },
      { nodeId: 'lan-4', score: 0.2, reasons: ['capabilities:reasoning', 'tags:local,private', 'priority:4'] },
    ]);
    expect(result.result.winner).toEqual({ nodeId: 'lan-2' });
  });

  test('keeps an unhealthy node in the candidates while the winner comes from the health-filtered plan', () => {
    const nodes = [makeNode('sick-1', { priority: 1 }), makeNode('well-3', { priority: 3 })];
    const registry = registryOf(nodes);
    registry.updateHealth('sick-1', 'unhealthy', undefined, 'refused');

    const result = planRoute(textRequest('fusion-auto'), makeConfig(nodes), registry);

    if (!result.ok) throw new Error(`planRoute failed: ${result.error.message}`);
    expect(result.result.candidates.map((c) => c.nodeId)).toEqual(['sick-1', 'well-3']);
    expect(result.result.winner).toEqual({ nodeId: 'well-3' });
  });
});

describe('router error statuses', () => {
  test('an unknown model is a 400 listing the synthetic models from every entry point', async () => {
    const errors = await errorsFrom(textRequest('fusion-nope'), [makeNode('r1')]);

    const expected: RouterError = {
      status: 400,
      message:
        'Unknown model "fusion-nope". Available: fusion-auto, fusion-fast, fusion-private, fusion-vision, fusion-lan',
    };
    expect(errors).toEqual({ planRoute: expected, route: expected, routeStreaming: expected });
  });

  test('a capability gap is a 422 with the planner message as detail from every entry point', async () => {
    const nodes = [makeNode('v1', { capabilities: ['vision'] }), makeNode('r1')];

    const errors = await errorsFrom(imageRequest('fusion-fast'), nodes);

    const message = 'Profile "fast" (maxStages=1) cannot satisfy required capabilities: vision';
    const expected: RouterError = { status: 422, message, detail: message };
    expect(errors).toEqual({ planRoute: expected, route: expected, routeStreaming: expected });
  });

  test('a stage without a usable node is a 503 from every entry point', async () => {
    const nodes = [makeNode('embed', { capabilities: ['embedding'] }), makeNode('r-off', { enabled: false })];

    const errors = await errorsFrom(textRequest('fusion-auto'), nodes);

    const message = 'No healthy node for capabilities [reasoning] with profile "auto"';
    const expected: RouterError = { status: 503, message, detail: message };
    expect(errors).toEqual({ planRoute: expected, route: expected, routeStreaming: expected });
    expect(adapter.calls).toBe(0);
  });

  test('route() answers a failed execution with 502 and records the error in the trace', async () => {
    const nodes = [makeNode('r1')];
    const events: RecordedTrace[] = [];

    const result = await route(textRequest('fusion-auto'), makeConfig(nodes), registryOf(nodes), makeTrace(events));

    const message = 'Stage 0 (reasoning) failed: no healthy nodes available after fallback';
    expect(result).toEqual({ ok: false, error: { status: 502, message } });
    expect(adapter.calls).toBe(1);
    expect(events.map((e) => e.phase)).toEqual(['classify', 'plan', 'error']);
    expect(events[2].data).toEqual({ message });
  });
});
