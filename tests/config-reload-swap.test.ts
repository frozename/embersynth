import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { registerAdapter, resetAdapters } from '../src/adapters/index.js';
import { createServer } from '../src/api/server.js';
import { loadConfig } from '../src/config/loader.js';
import { reloadConfigFromDisk } from '../src/config/reload.js';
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

// #22: pin how reloadConfigFromDisk (src/config/reload.ts) swaps state in. On
// success the caller's config object is updated in place, the old monitor is
// stopped and a new one probes the new node set. When the registry swap
// throws, the previous nodes and health snapshot come back and the config and
// monitor are left alone. Nodes use an in-process adapter, so no probe leaves
// the process; every config file lives in a temp dir.

/** Records which node ids the health monitor probes; never touches the network. */
class ProbeAdapter implements ProviderAdapter {
  readonly type = 'reload-probe';
  readonly probed: string[] = [];

  async sendRequest(_node: NodeDefinition, _request: AdapterRequest): Promise<AdapterResponse> {
    throw new Error('reload-probe: chat is not used');
  }

  async checkHealth(node: NodeDefinition): Promise<HealthStatus> {
    this.probed.push(node.id);
    return { nodeId: node.id, state: 'healthy', consecutiveFailures: 0 };
  }
}

/** A HealthMonitor that counts stop() calls and is never started. */
class CountingMonitor extends HealthMonitor {
  stops = 0;

  override stop(): void {
    this.stops++;
    super.stop();
  }
}

/** Applies the node set like NodeRegistry, then throws when it contains `poisonId`. */
class PoisonedLoadRegistry extends NodeRegistry {
  private readonly poisonId: string;

  constructor(poisonId: string) {
    super();
    this.poisonId = poisonId;
  }

  override load(nodes: NodeDefinition[]): void {
    super.load(nodes);
    if (nodes.some((n) => n.id === this.poisonId)) {
      throw new Error(`registry refused ${this.poisonId}`);
    }
  }
}

interface ConfigShape {
  nodeIds: string[];
  profileIds: string[];
  syntheticModels: Record<string, string>;
  maxRetries?: number;
}

let runtimeDir = '';
let configPath = '';
let adapter: ProbeAdapter;
const envKeys = ['EMBERSYNTH_HOST', 'EMBERSYNTH_PORT'] as const;
const savedEnv: Partial<Record<(typeof envKeys)[number], string>> = {};

function writeConfig(shape: ConfigShape): void {
  writeFileSync(
    configPath,
    stringifyYaml({
      server: { host: '127.0.0.1', port: 0 },
      nodes: shape.nodeIds.map((id) => ({
        id,
        label: id,
        endpoint: 'http://127.0.0.1:9',
        capabilities: ['reasoning'],
        providerType: 'reload-probe',
        priority: 1,
      })),
      profiles: shape.profileIds.map((id) => ({ id, label: id })),
      syntheticModels: shape.syntheticModels,
      ...(shape.maxRetries === undefined ? {} : { policy: { maxRetries: shape.maxRetries } }),
    }),
  );
}

const initialShape: ConfigShape = {
  nodeIds: ['node-a', 'node-b'],
  profileIds: ['auto'],
  syntheticModels: { 'fusion-auto': 'auto' },
};

/** Loads the current file into a registry plus a never-started counting monitor. */
function loadLive(registry: NodeRegistry = new NodeRegistry()): {
  config: EmberSynthConfig;
  registry: NodeRegistry;
  monitor: CountingMonitor;
  monitorRef: { current: HealthMonitor };
} {
  const config = loadConfig(configPath);
  registry.load(config.nodes);
  const monitor = new CountingMonitor(config, registry);
  return { config, registry, monitor, monitorRef: { current: monitor } };
}

function ids(nodes: NodeDefinition[]): string[] {
  return nodes.map((n) => n.id).sort();
}

beforeEach(() => {
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-reload-swap-'));
  configPath = join(runtimeDir, 'embersynth.yaml');
  writeConfig(initialShape);
  adapter = new ProbeAdapter();
  registerAdapter(adapter);
});

afterEach(() => {
  resetAdapters();
  rmSync(runtimeDir, { recursive: true, force: true });
  for (const key of envKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('reloadConfigFromDisk success swap', () => {
  test('updates the caller config in place and reports profile counts', () => {
    const live = loadLive();
    const configRef = live.config;
    expect(configRef.syntheticModels['fusion-gw-one']).toBeUndefined();
    writeConfig({
      nodeIds: ['node-a', 'node-c'],
      profileIds: ['auto', 'gw-one'],
      syntheticModels: { 'fusion-auto': 'auto', 'fusion-gw-one': 'gw-one' },
      maxRetries: 0,
    });

    const result = reloadConfigFromDisk({ configPath, ...live });

    try {
      expect(result).toEqual({
        ok: true,
        configPath,
        nodesBefore: 2,
        nodesAfter: 2,
        profilesBefore: 1,
        profilesAfter: 2,
        added: ['node-c'],
        removed: ['node-b'],
      });
      expect(live.config).toBe(configRef);
      expect(configRef.profiles.map((p) => p.id)).toEqual(['auto', 'gw-one']);
      expect(configRef.syntheticModels['fusion-gw-one']).toBe('gw-one');
      expect(configRef.policy.maxRetries).toBe(0);
      expect(ids(configRef.nodes)).toEqual(['node-a', 'node-c']);
    } finally {
      live.monitorRef.current.stop();
    }
  });

  test('stops the old monitor and starts a new one over the new node set', () => {
    const live = loadLive();
    writeConfig({ ...initialShape, nodeIds: ['node-a', 'node-c'] });

    reloadConfigFromDisk({ configPath, ...live });

    try {
      expect(live.monitor.stops).toBe(1);
      expect(live.monitorRef.current).not.toBe(live.monitor);
      expect(live.monitorRef.current).toBeInstanceOf(HealthMonitor);
      // start() probes every enabled node synchronously before its first await.
      expect([...adapter.probed].sort()).toEqual(['node-a', 'node-c']);
    } finally {
      live.monitorRef.current.stop();
    }
  });

  test('a running server lists the reloaded synthetic models on GET /v1/models', async () => {
    const live = loadLive();
    const server = createServer(live.config, live.registry, {
      onReload: () => reloadConfigFromDisk({ configPath, ...live }),
    });
    const base = `http://127.0.0.1:${server.port}`;
    const modelIds = async (): Promise<string[]> => {
      const body = (await (await fetch(`${base}/v1/models`)).json()) as { data: Array<{ id: string }> };
      return body.data.map((m) => m.id);
    };

    try {
      expect(await modelIds()).not.toContain('fusion-gw-one');
      writeConfig({
        ...initialShape,
        profileIds: ['auto', 'gw-one'],
        syntheticModels: { 'fusion-auto': 'auto', 'fusion-gw-one': 'gw-one' },
      });

      const res = await fetch(`${base}/config/reload`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await modelIds()).toContain('fusion-gw-one');
    } finally {
      server.stop(true);
      live.monitorRef.current.stop();
    }
  });
});

describe('reloadConfigFromDisk failures', () => {
  test('a missing config file reports the loader error and leaves config, registry and monitor alone', () => {
    const live = loadLive();
    const configBefore = structuredClone(live.config);
    rmSync(configPath);

    const result = reloadConfigFromDisk({ configPath, ...live });

    expect(result).toEqual({
      ok: false,
      configPath,
      nodesBefore: 2,
      nodesAfter: 2,
      profilesBefore: 1,
      profilesAfter: 1,
      added: [],
      removed: [],
      error: `Config file not found: ${configPath}`,
    });
    expect(live.config).toEqual(configBefore);
    expect(ids(live.registry.getAll())).toEqual(['node-a', 'node-b']);
    expect(live.monitorRef.current).toBe(live.monitor);
    expect(live.monitor.stops).toBe(0);
    expect(adapter.probed).toEqual([]);
  });

  test('a throwing registry swap restores the previous nodes and health snapshot', () => {
    const live = loadLive(new PoisonedLoadRegistry('node-poison'));
    live.registry.updateHealth('node-a', 'healthy', 12);
    live.registry.updateHealth('node-b', 'unhealthy', undefined, 'refused');
    const healthBefore = {
      a: structuredClone(live.registry.getHealth('node-a')),
      b: structuredClone(live.registry.getHealth('node-b')),
    };
    writeConfig({ ...initialShape, nodeIds: ['node-a', 'node-poison'] });

    const result = reloadConfigFromDisk({ configPath, ...live });

    expect(result).toEqual({
      ok: false,
      configPath,
      nodesBefore: 2,
      nodesAfter: 2,
      profilesBefore: 1,
      profilesAfter: 1,
      added: [],
      removed: [],
      error: 'registry refused node-poison',
    });
    expect(ids(live.registry.getAll())).toEqual(['node-a', 'node-b']);
    expect(live.registry.getById('node-poison')).toBeUndefined();
    expect(live.registry.getHealth('node-a')).toEqual(healthBefore.a);
    // node-b was pruned by the failed load; only the snapshot brings it back.
    expect(live.registry.getHealth('node-b')).toEqual(healthBefore.b);
    expect(live.registry.getHealth('node-poison')).toBeUndefined();
  });

  test('a throwing registry swap leaves the config and the running monitor untouched', () => {
    const live = loadLive(new PoisonedLoadRegistry('node-poison'));
    const configBefore = structuredClone(live.config);
    writeConfig({
      nodeIds: ['node-a', 'node-poison'],
      profileIds: ['auto', 'gw-one'],
      syntheticModels: { 'fusion-auto': 'auto', 'fusion-gw-one': 'gw-one' },
    });

    const result = reloadConfigFromDisk({ configPath, ...live });

    expect(result.ok).toBe(false);
    expect(live.config).toEqual(configBefore);
    expect(live.monitorRef.current).toBe(live.monitor);
    expect(live.monitor.stops).toBe(0);
    expect(adapter.probed).toEqual([]);
  });
});
