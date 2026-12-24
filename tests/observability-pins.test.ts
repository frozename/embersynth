/**
 * Pins for the small observability helpers: the TraceStore ring buffer, the
 * /metrics snapshot and resolveFinishReason. Each describe block names the
 * production mutation that one of its tests is known to catch.
 */
import { describe, test, expect } from 'bun:test';
import { TraceStore } from '../src/tracing/store.js';
import { handleMetrics, type MetricsSnapshot } from '../src/api/metrics.js';
import { NodeRegistry } from '../src/registry/registry.js';
import { resolveFinishReason } from '../src/adapters/finish-reason.js';
import { DEFAULT_POLICY } from '../src/config/defaults.js';
import type { EmberSynthConfig, NodeDefinition } from '../src/types/index.js';

function makeNode(overrides: Partial<NodeDefinition> = {}): NodeDefinition {
  return {
    id: 'node',
    label: 'Node',
    endpoint: 'http://127.0.0.1:1',
    transport: 'http',
    enabled: true,
    capabilities: ['reasoning'],
    tags: [],
    auth: { type: 'none' },
    health: {},
    timeout: {},
    priority: 10,
    providerType: 'openai-compatible',
    ...overrides,
  };
}

function makeConfig(overrides: Partial<EmberSynthConfig> = {}): EmberSynthConfig {
  return {
    server: { host: '127.0.0.1', port: 0 },
    nodes: [],
    profiles: [],
    policy: DEFAULT_POLICY,
    syntheticModels: {},
    ...overrides,
  };
}

async function snapshot(config: EmberSynthConfig, registry: NodeRegistry): Promise<MetricsSnapshot> {
  return (await handleMetrics(config, registry).json()) as MetricsSnapshot;
}

// Mutations caught here:
//  - dropping the `isNew` guard (evicting on every record) fails
//    "appending to a known trace at capacity evicts nothing";
//  - `Math.max(1, maxTraces)` -> `maxTraces` makes "a capacity below one is
//    clamped to one" never finish: with a capacity of 0 the eviction loop
//    spins on an empty order, so the run hangs instead of passing;
//  - moving a trace to the back of `order` on every record (LRU instead of
//    FIFO) fails "eviction is by first insertion, not by last write".
describe('TraceStore capacity and eviction order', () => {
  test('appending to a known trace at capacity evicts nothing', () => {
    const store = new TraceStore(2);
    store.record({ traceId: 'a', timestamp: 1, phase: 'classify', data: {} });
    store.record({ traceId: 'b', timestamp: 2, phase: 'classify', data: {} });
    store.record({ traceId: 'a', timestamp: 3, phase: 'plan', data: {} });
    store.record({ traceId: 'b', timestamp: 4, phase: 'plan', data: {} });

    expect(store.getTrace('a')?.map((e) => e.phase)).toEqual(['classify', 'plan']);
    expect(store.getTrace('b')?.map((e) => e.phase)).toEqual(['classify', 'plan']);
    expect(store.listTraces().map((t) => t.traceId)).toEqual(['b', 'a']);
  });

  test('eviction is by first insertion, not by last write', () => {
    const store = new TraceStore(2);
    store.record({ traceId: 'a', timestamp: 1, phase: 'classify', data: {} });
    store.record({ traceId: 'b', timestamp: 2, phase: 'classify', data: {} });
    // A later write to "a" does not make it the newest trace.
    store.record({ traceId: 'a', timestamp: 3, phase: 'execute-complete', data: {} });
    store.record({ traceId: 'c', timestamp: 4, phase: 'classify', data: {} });

    expect(store.getTrace('a')).toBeUndefined();
    expect(store.getTrace('b')).toBeDefined();
    expect(store.getTrace('c')).toBeDefined();
    expect(store.listTraces().map((t) => t.traceId)).toEqual(['c', 'b']);
  });

  test('a capacity below one is clamped to one', () => {
    for (const capacity of [0, -5]) {
      const store = new TraceStore(capacity);
      store.record({ traceId: 'first', timestamp: 1, phase: 'classify', data: {} });
      expect(store.getTrace('first')).toHaveLength(1);
      store.record({ traceId: 'second', timestamp: 2, phase: 'classify', data: {} });
      expect(store.getTrace('first')).toBeUndefined();
      expect(store.listTraces()).toEqual([{ traceId: 'second', startedAt: 2, eventCount: 1 }]);
    }
  });

  test('startedAt is the first event timestamp, eventCount counts every event', () => {
    const store = new TraceStore();
    store.record({ traceId: 't', timestamp: 50, phase: 'classify', data: {} });
    store.record({ traceId: 't', timestamp: 10, phase: 'plan', data: {} });
    store.record({ traceId: 't', timestamp: 90, phase: 'error', data: {} });
    expect(store.listTraces()).toEqual([{ traceId: 't', startedAt: 50, eventCount: 3 }]);
  });

  test('a limit above the trace count returns every trace; zero returns none', () => {
    const store = new TraceStore();
    store.record({ traceId: 'x', timestamp: 1, phase: 'classify', data: {} });
    store.record({ traceId: 'y', timestamp: 2, phase: 'classify', data: {} });
    expect(store.listTraces(10).map((t) => t.traceId)).toEqual(['y', 'x']);
    expect(store.listTraces(0)).toEqual([]);
  });

  test('the store keeps recording after clear', () => {
    const store = new TraceStore(1);
    store.record({ traceId: 'old', timestamp: 1, phase: 'classify', data: {} });
    store.clear();
    store.record({ traceId: 'new', timestamp: 2, phase: 'classify', data: {} });
    expect(store.listTraces()).toEqual([{ traceId: 'new', startedAt: 2, eventCount: 1 }]);
  });
});

// Mutations caught here:
//  - `healthCounts[h.state]++` -> counting only healthy/unhealthy fails
//    "health counts cover all four states";
//  - `enabled: registry.getEnabled().length` -> `allNodes.length` fails
//    "health counts cover all four states" (enabled is 3 of 4);
//  - dropping `new Date(...).toISOString()` (raw epoch number) fails
//    "node details carry failures, last check and label";
//  - `profiles.map(p => ({ id, label }))` leaking the whole profile fails
//    "profiles carry only id and label".
describe('handleMetrics snapshot', () => {
  test('health counts cover all four states and enabled excludes disabled nodes', async () => {
    const registry = new NodeRegistry();
    registry.load([
      makeNode({ id: 'h' }),
      makeNode({ id: 'd' }),
      makeNode({ id: 'u', health: { unhealthyAfter: 1 } }),
      makeNode({ id: 'k', enabled: false }),
    ]);
    registry.updateHealth('h', 'healthy', 5);
    registry.updateHealth('d', 'degraded');
    registry.updateHealth('u', 'unhealthy');

    const data = await snapshot(makeConfig(), registry);
    expect(data.nodes).toEqual({
      total: 4,
      enabled: 3,
      healthy: 1,
      degraded: 1,
      unhealthy: 1,
      unknown: 1,
    });
    expect(data.node_details.map((n) => [n.id, n.enabled, n.health])).toEqual([
      ['h', true, 'healthy'],
      ['d', true, 'degraded'],
      ['u', true, 'unhealthy'],
      ['k', false, 'unknown'],
    ]);
  });

  test('node details carry failures, last check and label', async () => {
    const registry = new NodeRegistry();
    registry.load([makeNode({ id: 'n', label: 'The node' }), makeNode({ id: 'fresh' })]);
    registry.updateHealth('n', 'unhealthy', undefined, 'down');
    registry.updateHealth('n', 'unhealthy', undefined, 'down');

    const data = await snapshot(makeConfig(), registry);
    const [n, fresh] = data.node_details;

    expect(n.label).toBe('The node');
    // Below the default unhealthyAfter of 3, failures report as degraded.
    expect(n.health).toBe('degraded');
    expect(n.consecutive_failures).toBe(2);
    expect(typeof n.last_check).toBe('string');
    expect(new Date(n.last_check!).toISOString()).toBe(n.last_check!);
    expect(n.last_check).toBe(new Date(registry.getHealth('n')!.lastCheck!).toISOString());
    expect('latency_ms' in n).toBe(false);

    // A node never probed has no last_check and no latency in the JSON body.
    expect(fresh.consecutive_failures).toBe(0);
    expect('last_check' in fresh).toBe(false);
    expect('latency_ms' in fresh).toBe(false);
  });

  test('profiles carry only id and label; synthetic models list the map keys in order', async () => {
    const config = makeConfig({
      profiles: [
        { id: 'p1', label: 'One', description: 'secret detail', requiredTags: ['private'] },
        { id: 'p2', label: 'Two' },
      ],
      syntheticModels: { 'fusion-b': 'p2', 'fusion-a': 'p1' },
    });
    const registry = new NodeRegistry();
    registry.load([]);

    const data = await snapshot(config, registry);
    expect(data.profiles).toEqual([
      { id: 'p1', label: 'One' },
      { id: 'p2', label: 'Two' },
    ]);
    expect(data.synthetic_models).toEqual(['fusion-b', 'fusion-a']);
    expect(data.nodes.total).toBe(0);
    expect(data.node_details).toEqual([]);
  });

  test('service and version come from the package', async () => {
    const pkg = (await import('../package.json')).default as { version: string };
    const registry = new NodeRegistry();
    registry.load([]);
    const data = await snapshot(makeConfig(), registry);
    expect(data.service).toBe('embersynth');
    expect(data.version).toBe(pkg.version);
  });
});

// Mutations caught here:
//  - `if (upstream)` -> `if (upstream != null)` fails "an empty upstream
//    string is treated as missing";
//  - `toolCalls.length > 0` -> `>= 0` fails "an empty tool-call array is no
//    tool calls";
//  - deriving tool_calls before checking upstream fails "an upstream reason
//    always wins".
describe('resolveFinishReason', () => {
  test('an upstream reason always wins, even with tool calls present', () => {
    expect(resolveFinishReason('length', [{ id: 'c1' }])).toBe('length');
    expect(resolveFinishReason('content_filter', null)).toBe('content_filter');
    expect(resolveFinishReason('stop', [{ id: 'c1' }])).toBe('stop');
    expect(resolveFinishReason('provider_specific', undefined)).toBe('provider_specific');
  });

  test('missing, null or empty upstream derives from tool calls', () => {
    expect(resolveFinishReason(undefined, [{ id: 'c1' }])).toBe('tool_calls');
    expect(resolveFinishReason(null, [{ id: 'c1' }, { id: 'c2' }])).toBe('tool_calls');
    expect(resolveFinishReason('', [{ id: 'c1' }])).toBe('tool_calls');
  });

  test('an empty tool-call array, null or undefined is no tool calls', () => {
    expect(resolveFinishReason(undefined, [])).toBe('stop');
    expect(resolveFinishReason(null, null)).toBe('stop');
    expect(resolveFinishReason('', undefined)).toBe('stop');
  });
});
