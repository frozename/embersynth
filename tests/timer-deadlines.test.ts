/**
 * Pins the timers nothing else pins: the GenericHttpAdapter request and health
 * deadlines, the healthAll probe deadline and the HealthMonitor interval schedule.
 * Every case runs under bun:test fake timers and a fetch fake that only settles
 * when its signal aborts, so time moves only when a test advances it: no network,
 * no wall-clock bounds, no sleeps. setImmediate stays real under fake timers and
 * is used to let pending promise callbacks run between advances.
 */
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { GenericHttpAdapter } from '../src/adapters/generic-http.js';
import { registerAdapter, resetAdapters } from '../src/adapters/index.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { healthAll } from '../src/health/index.js';
import { HealthMonitor } from '../src/health/monitor.js';
import { NodeRegistry } from '../src/registry/registry.js';
import type {
  AdapterRequest,
  AdapterResponse,
  EmberSynthConfig,
  HealthStatus,
  NodeDefinition,
  ProviderAdapter,
} from '../src/types/index.js';

function makeNode(overrides: Partial<NodeDefinition> = {}): NodeDefinition {
  return {
    id: 'timer-node',
    label: 'Timer Node',
    endpoint: 'http://timer.local:9000',
    transport: 'http',
    enabled: true,
    capabilities: ['reasoning'],
    tags: [],
    auth: { type: 'none' },
    health: {},
    timeout: {},
    priority: 10,
    providerType: 'generic-http',
    ...overrides,
  };
}

function configWith(nodes: NodeDefinition[]): EmberSynthConfig {
  return { ...DEFAULT_CONFIG, nodes };
}

/** Lets every promise callback queued so far run; setImmediate is not faked. */
function drain(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

interface PendingCall {
  url: string;
  signal: AbortSignal;
}

const realFetch = globalThis.fetch;
let pending: PendingCall[] = [];
/** When set, fetch answers with this status at once instead of waiting for an abort. */
let answerStatus: number | undefined;

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function installHangingFetch(): void {
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal;
    if (!signal) return Promise.reject(new Error('fetch called without a signal'));
    pending.push({ url: urlOf(input), signal });
    if (answerStatus !== undefined) {
      return Promise.resolve(new Response('{}', { status: answerStatus }));
    }
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  globalThis.fetch = Object.assign(impl, { preconnect: realFetch.preconnect.bind(realFetch) });
}

function onlyPending(): PendingCall {
  expect(pending.length).toBe(1);
  const call = pending[0];
  if (call === undefined) throw new Error('fetch was not called');
  return call;
}

const minimalRequest: AdapterRequest = { messages: [{ role: 'user', content: 'hi' }] };

beforeEach(() => {
  pending = [];
  answerStatus = undefined;
  installHangingFetch();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  resetAdapters();
});

// Mutation caught: in sendRequest, `node.timeout.requestMs ?? 120_000` -> `node.timeout.connectMs ?? 120_000`
// (or the timer callback `() => controller.abort()` -> `() => {}`).
describe('GenericHttpAdapter.sendRequest deadline', () => {
  test('aborts the upstream fetch exactly at node.timeout.requestMs and rejects', async () => {
    const adapter = new GenericHttpAdapter();
    const result = adapter.sendRequest(makeNode({ timeout: { requestMs: 500, connectMs: 50 } }), minimalRequest);
    const call = onlyPending();

    jest.advanceTimersByTime(499);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    await expect(result).rejects.toThrow(/abort/i);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('falls back to a 120000ms deadline when requestMs is not set', async () => {
    const adapter = new GenericHttpAdapter();
    const result = adapter.sendRequest(makeNode(), minimalRequest);
    const call = onlyPending();

    jest.advanceTimersByTime(119_999);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    await expect(result).rejects.toThrow(/abort/i);
  });

  test('a caller abort mid-flight aborts the fetch before the deadline and clears the timer', async () => {
    const adapter = new GenericHttpAdapter();
    const caller = new AbortController();
    const result = adapter.sendRequest(makeNode({ timeout: { requestMs: 500 } }), minimalRequest, caller.signal);
    const call = onlyPending();
    expect(call.signal.aborted).toBe(false);

    caller.abort();

    expect(call.signal.aborted).toBe(true);
    await expect(result).rejects.toThrow(/abort/i);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a reply before the deadline disarms the timer', async () => {
    answerStatus = 200;
    const adapter = new GenericHttpAdapter();

    const response = await adapter.sendRequest(makeNode({ timeout: { requestMs: 500 } }), minimalRequest);

    expect(response.content).toBe('');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a non-ok reply also disarms the timer', async () => {
    answerStatus = 502;
    const adapter = new GenericHttpAdapter();

    await expect(adapter.sendRequest(makeNode({ id: 'bad' }), minimalRequest)).rejects.toThrow('Node bad returned 502');
    expect(jest.getTimerCount()).toBe(0);
  });
});

// Mutation caught: in checkHealth, `node.health.timeoutMs ?? 5_000` -> `node.health.intervalMs ?? 5_000`.
describe('GenericHttpAdapter.checkHealth deadline', () => {
  test('resolves unhealthy exactly at node.health.timeoutMs when the probe never answers', async () => {
    const adapter = new GenericHttpAdapter();
    const result = adapter.checkHealth(makeNode({ id: 'slow', health: { timeoutMs: 300, intervalMs: 1_000 } }));
    const call = onlyPending();
    expect(call.url).toBe('http://timer.local:9000/health');

    jest.advanceTimersByTime(299);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    const status = await result;
    expect(status.nodeId).toBe('slow');
    expect(status.state).toBe('unhealthy');
    expect(status.consecutiveFailures).toBe(1);
    expect(status.error).toMatch(/abort/i);
    expect(status.latencyMs).toBeUndefined();
  });

  test('falls back to a 5000ms deadline when health.timeoutMs is not set', async () => {
    const adapter = new GenericHttpAdapter();
    const result = adapter.checkHealth(makeNode());
    const call = onlyPending();

    jest.advanceTimersByTime(4_999);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    expect((await result).state).toBe('unhealthy');
  });

  test('a probe that answers disarms the timer', async () => {
    answerStatus = 200;
    const adapter = new GenericHttpAdapter();

    const status = await adapter.checkHealth(makeNode({ health: { timeoutMs: 300 } }));

    expect(status.state).toBe('healthy');
    expect(jest.getTimerCount()).toBe(0);
  });
});

// Mutation caught: `const DEFAULT_TIMEOUT_MS = 2_000;` -> `5_000`
// (or `opts.timeoutMs ?? DEFAULT_TIMEOUT_MS` -> `DEFAULT_TIMEOUT_MS`).
describe('healthAll probe deadline', () => {
  test('a probe that never answers is aborted at opts.timeoutMs and reported unreachable', async () => {
    const result = healthAll(configWith([makeNode({ id: 'hung', endpoint: 'http://hung:1' })]), {
      timeoutMs: 250,
    });
    const call = onlyPending();
    expect(call.url).toBe('http://hung:1/health');

    jest.advanceTimersByTime(249);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    const report = await result;
    expect(report.worst).toBe('down');
    expect(report.nodes.length).toBe(1);
    expect(report.nodes[0].id).toBe('hung');
    expect(report.nodes[0].reachable).toBe(false);
    expect(report.nodes[0].error).toMatch(/abort/i);
    expect(typeof report.nodes[0].latencyMs).toBe('number');
  });

  test('the default deadline is 2000ms', async () => {
    const result = healthAll(configWith([makeNode({ id: 'hung', endpoint: 'http://hung:1' })]));
    const call = onlyPending();

    jest.advanceTimersByTime(1_999);
    expect(call.signal.aborted).toBe(false);

    jest.advanceTimersByTime(1);
    expect(call.signal.aborted).toBe(true);
    expect((await result).worst).toBe('down');
  });

  test('every probe gets its own deadline and settled probes leave no timer behind', async () => {
    answerStatus = 200;

    const report = await healthAll(
      configWith([makeNode({ id: 'a', endpoint: 'http://a:1' }), makeNode({ id: 'b', endpoint: 'http://b:1' })]),
      { timeoutMs: 250 },
    );

    expect(report.worst).toBe('ok');
    expect(pending.map((call) => call.url)).toEqual(['http://a:1/health', 'http://b:1/health']);
    expect(pending[0].signal).not.toBe(pending[1].signal);
    expect(jest.getTimerCount()).toBe(0);
  });
});

/** Records each checkHealth call by node id and answers healthy at once. */
class CountingAdapter implements ProviderAdapter {
  readonly type = 'pin-timer';
  readonly calls: string[] = [];

  async sendRequest(_node: NodeDefinition, _request: AdapterRequest, _signal?: AbortSignal): Promise<AdapterResponse> {
    throw new Error('HealthMonitor never sends requests');
  }

  async checkHealth(node: NodeDefinition, _signal?: AbortSignal): Promise<HealthStatus> {
    this.calls.push(node.id);
    return { nodeId: node.id, state: 'healthy', latencyMs: 1, consecutiveFailures: 0 };
  }
}

function monitorNode(id: string, health: NodeDefinition['health'], enabled = true): NodeDefinition {
  return makeNode({ id, health, enabled, providerType: 'pin-timer' });
}

interface MonitorHarness {
  adapter: CountingAdapter;
  monitor: HealthMonitor;
}

function monitorFor(nodes: NodeDefinition[]): MonitorHarness {
  const adapter = new CountingAdapter();
  registerAdapter(adapter);
  const registry = new NodeRegistry();
  registry.load(nodes);
  return { adapter, monitor: new HealthMonitor(configWith(nodes), registry) };
}

function countOf(calls: string[], id: string): number {
  return calls.filter((call) => call === id).length;
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await drain();
}

// Mutation caught: in start(), `node.health.intervalMs ?? 30_000` -> `30_000`
// (or dropping `this.running = false` from stop(), which makes a restart a no-op).
describe('HealthMonitor start/stop schedule', () => {
  test('start checks every enabled node at once, then each on its own intervalMs', async () => {
    const { adapter, monitor } = monitorFor([
      monitorNode('fast', { intervalMs: 1_000 }),
      monitorNode('slow', { intervalMs: 3_000 }),
      monitorNode('off', { intervalMs: 1_000 }, false),
    ]);

    monitor.start();

    expect(adapter.calls).toEqual(['fast', 'slow']);
    expect(jest.getTimerCount()).toBe(2);
    await drain();

    await advance(999);
    expect(adapter.calls.length).toBe(2);

    await advance(1);
    await advance(1_000);
    await advance(1_000);
    expect(countOf(adapter.calls, 'fast')).toBe(4);
    expect(countOf(adapter.calls, 'slow')).toBe(2);
    expect(countOf(adapter.calls, 'off')).toBe(0);
    monitor.stop();
  });

  test('a node without health.intervalMs is rechecked every 30000ms', async () => {
    const { adapter, monitor } = monitorFor([monitorNode('plain', {})]);

    monitor.start();
    await drain();
    expect(adapter.calls).toEqual(['plain']);

    await advance(29_999);
    expect(adapter.calls).toEqual(['plain']);

    await advance(1);
    expect(adapter.calls).toEqual(['plain', 'plain']);
    monitor.stop();
  });

  test('a second start while running arms no extra timers and runs no extra check', async () => {
    const { adapter, monitor } = monitorFor([monitorNode('a', { intervalMs: 1_000 })]);

    monitor.start();
    monitor.start();

    expect(adapter.calls).toEqual(['a']);
    expect(jest.getTimerCount()).toBe(1);
    monitor.stop();
  });

  test('stop clears every interval, and a later start arms them again', async () => {
    const { adapter, monitor } = monitorFor([
      monitorNode('a', { intervalMs: 1_000 }),
      monitorNode('b', { intervalMs: 2_000 }),
    ]);

    monitor.start();
    await drain();
    monitor.stop();

    expect(jest.getTimerCount()).toBe(0);
    await advance(10_000);
    expect(adapter.calls).toEqual(['a', 'b']);

    monitor.start();
    await drain();
    expect(adapter.calls).toEqual(['a', 'b', 'a', 'b']);
    expect(jest.getTimerCount()).toBe(2);

    await advance(1_000);
    expect(countOf(adapter.calls, 'a')).toBe(3);
    monitor.stop();
  });
});
