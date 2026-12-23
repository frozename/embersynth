import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadConfigWithReport, resolveConfigPath } from '../src/config/loader.js';
import { NodeRegistry } from '../src/registry/registry.js';
import { buildPlan } from '../src/router/planner.js';
import type { EmberSynthConfig, RequestClassification } from '../src/types/index.js';

// #22: pin env interpolation, the num() fallback, node defaults, duplicate
// node ids and the default merges of src/config/loader.ts.

let tempDir = '';

afterEach(() => {
  if (tempDir !== '') {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

/** Write `body` to <tempDir>/embersynth.yaml (one temp dir per test) and return the path. */
function writeConfig(body: string): string {
  if (tempDir === '') tempDir = mkdtempSync(join(tmpdir(), 'es-config-22-'));
  const configPath = join(tempDir, 'embersynth.yaml');
  writeFileSync(configPath, body);
  return configPath;
}

/** Run `fn` with each named env var set (or deleted when undefined), then restore them all. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const name of Object.keys(vars)) previous[name] = process.env[name];
  try {
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    return fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
}

/** loadConfig(configPath) with EMBERSYNTH_HOST/EMBERSYNTH_PORT unset unless `vars` sets them. */
function loadWith(configPath: string, vars: Record<string, string | undefined> = {}): EmberSynthConfig {
  return withEnv({ EMBERSYNTH_HOST: undefined, EMBERSYNTH_PORT: undefined, ...vars }, () => loadConfig(configPath));
}

describe('config loader: env interpolation (#22)', () => {
  test('a set variable wins over its fallback', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: "${ES_PIN_SET:-fb}"\n'), { ES_PIN_SET: 'real' });
    expect(config.nodes[0].id).toBe('real');
  });

  test('an unset variable uses its trimmed fallback', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: a\n    label: "${ES_PIN_UNSET:- fb }"\n'), { ES_PIN_UNSET: undefined });
    expect(config.nodes[0].label).toBe('fb');
  });

  test('an unset variable without a fallback becomes an empty string', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: a\n    label: "x${ES_PIN_UNSET}y"\n'), { ES_PIN_UNSET: undefined });
    expect(config.nodes[0].label).toBe('xy');
  });

  test('every reference in one string is replaced', () => {
    const config = loadWith(
      writeConfig('nodes:\n  - id: a\n    endpoint: "http://${ES_PIN_H:-localhost}:${ES_PIN_P:-9000}"\n'),
      { ES_PIN_H: undefined, ES_PIN_P: undefined },
    );
    expect(config.nodes[0].endpoint).toBe('http://localhost:9000');
  });

  test('strings inside arrays and nested objects are interpolated', () => {
    const config = loadWith(
      writeConfig(
        'nodes:\n  - id: a\n    tags: ["${ES_PIN_TAG:-private}", fixed]\n    health:\n      endpoint: "${ES_PIN_UNSET:-/hz}"\n',
      ),
      { ES_PIN_TAG: 'gpu', ES_PIN_UNSET: undefined },
    );
    expect(config.nodes[0].tags).toEqual(['gpu', 'fixed']);
    expect(config.nodes[0].health.endpoint).toBe('/hz');
  });
});

describe('config loader: numeric fallback (#22)', () => {
  test('priority: 0 is kept, and a missing priority defaults to 10', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: zero\n    priority: 0\n  - id: unset\n'));
    expect(config.nodes[0].priority).toBe(0);
    expect(config.nodes[1].priority).toBe(10);
  });

  test('an empty or non-numeric value falls back to the default', () => {
    const config = loadWith(
      writeConfig(
        'nodes:\n  - id: a\n    health:\n      intervalMs: ""\n      timeoutMs: abc\n      unhealthyAfter: "${ES_PIN_UNSET}"\n',
      ),
      { ES_PIN_UNSET: undefined },
    );
    expect(config.nodes[0].health.intervalMs).toBe(30_000);
    expect(config.nodes[0].health.timeoutMs).toBe(5_000);
    expect(config.nodes[0].health.unhealthyAfter).toBe(3);
  });

  test('a numeric string from interpolation becomes a number', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: a\n    timeout:\n      requestMs: "${ES_PIN_UNSET:-2500}"\n'), {
      ES_PIN_UNSET: undefined,
    });
    expect(config.nodes[0].timeout.requestMs).toBe(2500);
    expect(config.nodes[0].timeout.connectMs).toBe(5_000);
  });

  test('EMBERSYNTH_PORT overrides server.port, and a non-numeric value gives 7777', () => {
    const configPath = writeConfig('server:\n  port: 8123\n');
    expect(loadWith(configPath).server.port).toBe(8123);
    expect(loadWith(configPath, { EMBERSYNTH_PORT: '9100' }).server.port).toBe(9100);
    expect(loadWith(configPath, { EMBERSYNTH_PORT: 'abc' }).server.port).toBe(7777);
  });
});

describe('config loader: node defaults (#22)', () => {
  test('a node without id or label gets index-based names and the documented defaults', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: first\n  - endpoint: "http://pin-host:8080"\n'));
    expect(config.nodes[1]).toEqual({
      id: 'node-1',
      label: 'Node 1',
      endpoint: 'http://pin-host:8080',
      transport: 'http',
      enabled: true,
      capabilities: [],
      tags: [],
      auth: { type: 'none' },
      health: { endpoint: '/health', intervalMs: 30_000, timeoutMs: 5_000, unhealthyAfter: 3 },
      timeout: { requestMs: 120_000, connectMs: 5_000 },
      priority: 10,
      providerType: 'openai-compatible',
    });
    expect(config.nodes[0].endpoint).toBe('http://localhost:8080');
    expect(config.nodes[0].label).toBe('Node 0');
  });

  test('enabled is false only for the boolean false', () => {
    const config = loadWith(
      writeConfig('nodes:\n  - id: a\n    enabled: false\n  - id: b\n    enabled: "false"\n  - id: c\n    enabled: 0\n'),
    );
    expect(config.nodes.map((n) => n.enabled)).toEqual([false, true, true]);
  });

  test('a non-object auth becomes type none and an object auth keeps its type', () => {
    const config = loadWith(writeConfig('nodes:\n  - id: a\n    auth: bearer\n  - id: b\n    auth:\n      type: bearer\n'));
    expect(config.nodes[0].auth).toEqual({ type: 'none' });
    expect(config.nodes[1].auth.type).toBe('bearer');
  });
});

describe('config loader: duplicate node ids (#22)', () => {
  test('keeps the first definition of a duplicated id', () => {
    const config = loadWith(
      writeConfig(
        'nodes:\n  - id: dup\n    label: First\n    endpoint: "http://first:1"\n  - id: other\n  - id: dup\n    label: Second\n    endpoint: "http://second:2"\n',
      ),
    );
    expect(config.nodes.map((n) => n.id)).toEqual(['dup', 'other']);
    expect(config.nodes[0].label).toBe('First');
    expect(config.nodes[0].endpoint).toBe('http://first:1');
  });

  test('loadConfigWithReport names every dropped definition and returns the config loadConfig returns', () => {
    const configPath = writeConfig('nodes:\n  - id: dup\n  - id: other\n  - id: dup\n  - id: twin\n  - id: dup\n  - id: twin\n');
    const report = withEnv({ EMBERSYNTH_HOST: undefined, EMBERSYNTH_PORT: undefined }, () => loadConfigWithReport(configPath));
    expect(report.duplicateNodeIds).toEqual(['dup', 'dup', 'twin']);
    expect(report.config.nodes.map((n) => n.id)).toEqual(['dup', 'other', 'twin']);
    expect(report.config).toEqual(loadWith(configPath));
  });

  test('loadConfigWithReport reports no duplicates for unique ids', () => {
    const configPath = writeConfig('nodes:\n  - id: a\n  - id: b\n');
    const report = withEnv({ EMBERSYNTH_HOST: undefined, EMBERSYNTH_PORT: undefined }, () => loadConfigWithReport(configPath));
    expect(report.duplicateNodeIds).toEqual([]);
  });
});

describe('config loader: merges with the defaults (#22)', () => {
  test('YAML syntheticModels are merged over the built-in map', () => {
    const config = loadWith(writeConfig('syntheticModels:\n  my-model: fast\n  fusion-fast: auto\n'));
    expect(config.syntheticModels).toEqual({
      'fusion-auto': 'auto',
      'fusion-fast': 'auto',
      'fusion-private': 'private',
      'fusion-vision': 'vision',
      'my-model': 'fast',
    });
  });

  test('YAML profiles keep only the built-in synthetic models whose profile they define', () => {
    const config = loadWith(writeConfig('profiles:\n  - id: private\n  - id: custom\nsyntheticModels:\n  my-model: custom\n'));
    expect(config.syntheticModels).toEqual({ 'fusion-private': 'private', 'my-model': 'custom' });
  });

  test('a YAML mapping to a missing profile is kept so check-config can report it', () => {
    const config = loadWith(writeConfig('profiles:\n  - id: private\nsyntheticModels:\n  fusion-auto: ghost\n  extra: nowhere\n'));
    expect(config.syntheticModels).toEqual({ 'fusion-auto': 'ghost', 'fusion-private': 'private', extra: 'nowhere' });
  });

  test('YAML profiles that define every built-in id keep the whole built-in map', () => {
    const config = loadWith(
      writeConfig('profiles:\n  - id: vision\n  - id: private\n  - id: fast\n  - id: auto\n'),
    );
    expect(config.syntheticModels).toEqual({
      'fusion-auto': 'auto',
      'fusion-fast': 'fast',
      'fusion-private': 'private',
      'fusion-vision': 'vision',
    });
  });

  test('a partial YAML policy keeps the other default policy keys', () => {
    const config = loadWith(writeConfig('policy:\n  maxRetries: 5\n'));
    expect(config.policy).toEqual({
      fallbackEnabled: true,
      maxRetries: 5,
      retryDelayMs: 500,
      requireHealthy: true,
      evidenceCompression: false,
    });
  });
});

describe('config loader: resolveConfigPath (#22)', () => {
  test('returns an explicit path that exists and undefined for one that does not', () => {
    const configPath = writeConfig('server:\n  port: 7777\n');
    expect(resolveConfigPath(configPath)).toBe(configPath);
    expect(resolveConfigPath(join(tempDir, 'missing.yaml'))).toBeUndefined();
  });
});

describe('config loader: policy coercion (#34)', () => {
  test('interpolated policy strings become numbers and booleans', () => {
    const config = loadWith(
      writeConfig(
        'policy:\n  maxRetries: "${ES_PIN_RETRIES:-2}"\n  retryDelayMs: "${ES_PIN_DELAY:-10}"\n  requireHealthy: "${ES_PIN_RH:-false}"\n',
      ),
      { ES_PIN_RETRIES: undefined, ES_PIN_DELAY: undefined, ES_PIN_RH: undefined },
    );
    expect(config.policy.maxRetries).toBe(2);
    expect(config.policy.retryDelayMs).toBe(10);
    expect(config.policy.requireHealthy).toBe(false);
    expect(config.policy).toEqual({
      fallbackEnabled: true,
      maxRetries: 2,
      retryDelayMs: 10,
      requireHealthy: false,
      evidenceCompression: false,
    });
  });

  test('the strings "false" and "true" switch every boolean policy key', () => {
    const config = loadWith(
      writeConfig(
        'policy:\n  fallbackEnabled: "${ES_PIN_FB:-true}"\n  requireHealthy: "false"\n  evidenceCompression: "${ES_PIN_EC:-false}"\n',
      ),
      { ES_PIN_FB: 'false', ES_PIN_EC: 'true' },
    );
    expect(config.policy.fallbackEnabled).toBe(false);
    expect(config.policy.requireHealthy).toBe(false);
    expect(config.policy.evidenceCompression).toBe(true);
  });

  test('a non-numeric maxRetries falls back to 2 and an empty retryDelayMs to 500', () => {
    const config = loadWith(writeConfig('policy:\n  maxRetries: abc\n  retryDelayMs: ""\n'));
    expect(config.policy.maxRetries).toBe(2);
    expect(config.policy.retryDelayMs).toBe(500);
  });

  test('maxRetries is clamped to a non-negative integer and a non-finite value gives 2', () => {
    expect(loadWith(writeConfig('policy:\n  maxRetries: -3\n')).policy.maxRetries).toBe(0);
    expect(loadWith(writeConfig('policy:\n  maxRetries: "1.7"\n')).policy.maxRetries).toBe(1);
    expect(loadWith(writeConfig('policy:\n  maxRetries: "Infinity"\n')).policy.maxRetries).toBe(2);
  });

  test('a value that is not a boolean or "true"/"false" keeps the default', () => {
    const config = loadWith(
      writeConfig('policy:\n  requireHealthy: 0\n  fallbackEnabled: "no"\n  evidenceCompression: "yes"\n'),
    );
    expect(config.policy.requireHealthy).toBe(true);
    expect(config.policy.fallbackEnabled).toBe(true);
    expect(config.policy.evidenceCompression).toBe(false);
  });

  test('evidenceMaxLength is coerced when numeric and left absent otherwise', () => {
    const coerced = loadWith(writeConfig('policy:\n  evidenceMaxLength: "${ES_PIN_EML:-300}"\n'), {
      ES_PIN_EML: undefined,
    });
    expect(coerced.policy.evidenceMaxLength).toBe(300);
    const unset = loadWith(writeConfig('policy:\n  maxRetries: 1\n'));
    expect('evidenceMaxLength' in unset.policy).toBe(false);
    const invalid = loadWith(writeConfig('policy:\n  evidenceMaxLength: abc\n'));
    expect('evidenceMaxLength' in invalid.policy).toBe(false);
  });

  test('unknown policy keys are dropped and a null or scalar policy gives the defaults', () => {
    const defaults = {
      fallbackEnabled: true,
      maxRetries: 2,
      retryDelayMs: 500,
      requireHealthy: true,
      evidenceCompression: false,
    };
    expect(Object.keys(loadWith(writeConfig('policy:\n  maxRetries: 1\n  extra: 7\n')).policy).sort()).toEqual([
      'evidenceCompression',
      'fallbackEnabled',
      'maxRetries',
      'requireHealthy',
      'retryDelayMs',
    ]);
    expect(loadWith(writeConfig('policy:\n')).policy).toEqual(defaults);
    expect(loadWith(writeConfig('policy: 5\n')).policy).toEqual(defaults);
  });
});

describe('config loader: profile coercion (#45)', () => {
  const STRICT_YAML =
    'nodes:\n  - id: a\n    capabilities: [reasoning]\n' +
    'profiles:\n  - id: strict\n' +
    '    allowDegradedNodes: "${ES_PIN_ALLOW_DEGRADED:-false}"\n' +
    '    preferLowerPriority: "${ES_PIN_PREFER_LOW:-false}"\n' +
    '    synthesisRequired: "false"\n' +
    'syntheticModels:\n  m: strict\n';
  const STRICT_VARS = { ES_PIN_ALLOW_DEGRADED: undefined, ES_PIN_PREFER_LOW: undefined };

  /** One profile `strict` whose body is the given YAML lines (already indented by four spaces). */
  function profileYaml(lines: string): string {
    return `profiles:\n  - id: strict\n${lines}`;
  }

  test('interpolated "false" profile booleans become false', () => {
    const profile = loadWith(writeConfig(STRICT_YAML), STRICT_VARS).profiles[0];
    expect(profile.allowDegradedNodes).toBe(false);
    expect(profile.preferLowerPriority).toBe(false);
    expect(profile.synthesisRequired).toBe(false);
  });

  test('interpolated "true" profile booleans become true', () => {
    const profile = loadWith(writeConfig(STRICT_YAML), { ES_PIN_ALLOW_DEGRADED: 'true', ES_PIN_PREFER_LOW: 'true' })
      .profiles[0];
    expect(profile.allowDegradedNodes).toBe(true);
    expect(profile.preferLowerPriority).toBe(true);
  });

  test('interpolated numeric profile strings become numbers', () => {
    const profile = loadWith(writeConfig(profileYaml('    maxStages: "${ES_PIN_MS:-2}"\n    maxLatencyMs: "750"\n')), {
      ES_PIN_MS: undefined,
    }).profiles[0];
    expect(profile.maxStages).toBe(2);
    expect(profile.maxLatencyMs).toBe(750);
  });

  test('native YAML booleans and numbers are kept as they are', () => {
    const profile = loadWith(
      writeConfig(
        profileYaml(
          '    allowDegradedNodes: true\n    preferLowerPriority: false\n    synthesisRequired: true\n    maxStages: 3\n    maxLatencyMs: 0\n',
        ),
      ),
    ).profiles[0];
    expect(profile.allowDegradedNodes).toBe(true);
    expect(profile.preferLowerPriority).toBe(false);
    expect(profile.synthesisRequired).toBe(true);
    expect(profile.maxStages).toBe(3);
    expect(profile.maxLatencyMs).toBe(0);
  });

  test('an absent, null or empty profile value stays unset so the routing default applies', () => {
    const profile = loadWith(
      writeConfig(
        profileYaml('    allowDegradedNodes: "${ES_PIN_UNSET}"\n    synthesisRequired: ~\n    maxStages: ""\n    maxLatencyMs: "  "\n'),
      ),
      { ES_PIN_UNSET: undefined },
    ).profiles[0];
    expect(profile.allowDegradedNodes).toBeUndefined();
    expect(profile.preferLowerPriority).toBeUndefined();
    expect(profile.synthesisRequired).toBeUndefined();
    expect(profile.maxStages).toBeUndefined();
    expect(profile.maxLatencyMs).toBeUndefined();
  });

  test('a profile boolean that is not true or false fails the load and names the profile and key', () => {
    expect(() => loadWith(writeConfig(profileYaml('    allowDegradedNodes: maybe\n')))).toThrow(
      'Profile "strict": allowDegradedNodes must be true or false, got "maybe"',
    );
    expect(() => loadWith(writeConfig(profileYaml('    preferLowerPriority: 0\n')))).toThrow(
      'Profile "strict": preferLowerPriority must be true or false, got 0',
    );
    expect(() =>
      loadWith(writeConfig(profileYaml('    synthesisRequired: "${ES_PIN_SR}"\n')), { ES_PIN_SR: 'False' }),
    ).toThrow('Profile "strict": synthesisRequired must be true or false, got "False"');
  });

  test('a profile number that is not numeric fails the load and names the profile and key', () => {
    expect(() => loadWith(writeConfig(profileYaml('    maxLatencyMs: abc\n')))).toThrow(
      'Profile "strict": maxLatencyMs must be a number, got "abc"',
    );
    expect(() =>
      loadWith(writeConfig(profileYaml('    maxStages: "${ES_PIN_MS}"\n')), { ES_PIN_MS: 'two' }),
    ).toThrow('Profile "strict": maxStages must be a number, got "two"');
    expect(() => loadWith(writeConfig(profileYaml('    maxStages: [2]\n')))).toThrow(
      'Profile "strict": maxStages must be a number, got [2]',
    );
    expect(() => loadWith(writeConfig(profileYaml('    maxStages: true\n')))).toThrow(
      'Profile "strict": maxStages must be a number, got true',
    );
    expect(() => loadWith(writeConfig(profileYaml('    maxLatencyMs: .nan\n')))).toThrow(
      'Profile "strict": maxLatencyMs must be a number, got NaN',
    );
  });

  test('a profile without an id is named by its index in the error', () => {
    expect(() =>
      loadWith(writeConfig('profiles:\n  - id: ok\n  - label: Nameless\n    maxStages: lots\n')),
    ).toThrow('Profile at index 1: maxStages must be a number, got "lots"');
  });

  test('allowDegradedNodes "false" from interpolation does not route to a degraded node', () => {
    const config = loadWith(writeConfig(STRICT_YAML), STRICT_VARS);
    const registry = new NodeRegistry();
    registry.load(config.nodes);
    registry.updateHealth('a', 'degraded');
    const classification: RequestClassification = {
      requiredCapabilities: ['reasoning'],
      hasVisionContent: false,
      hasEmbeddingRequest: false,
      hasRetrievalNeed: false,
      hasMemoryNeed: false,
      hasToolUse: false,
      estimatedComplexity: 'simple',
      suggestedStages: [['reasoning']],
    };
    const result = buildPlan(classification, config.profiles[0], { ...config.policy, requireHealthy: true }, registry);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.type).toBe('no-nodes');
  });
});
