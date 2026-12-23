import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

// Pins the embersynth CLI (src/cli/index.ts) by running it as a subprocess, the way
// `bun run cli:*` does: command dispatch and usage, config loading errors, the check-config
// errors, warnings and verdicts with their exit codes, the list-nodes and list-profiles
// output, the test-node argument checks and probe, and the status health lines. Every run
// gets --config (or a ./embersynth.yaml in a tempdir cwd), HOME points at the tempdir, and
// usage recording is off. Nodes that are probed point at a port-0 fixture server.

const CLI = resolve(import.meta.dir, '..', 'src', 'cli', 'index.ts');

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

let fixture: ReturnType<typeof Bun.serve> | null = null;
let fixtureUrl = '';
let recorded: RecordedRequest[] = [];
let runtimeDir = '';

beforeAll(() => {
  fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? ((await req.json().catch(() => null)) as unknown) : null;
      recorded.push({ method: req.method, path: url.pathname, body });

      if (url.pathname.startsWith('/sick/')) return new Response('down', { status: 503 });
      if (url.pathname.startsWith('/no-infer/')) {
        return url.pathname.endsWith('/health') ? Response.json({ status: 'ok' }) : new Response('boom', { status: 500 });
      }
      if (url.pathname === '/v1/health') return Response.json({ status: 'ok' });
      if (url.pathname === '/v1/chat/completions') {
        return Response.json({
          id: 'cmpl-cli',
          object: 'chat.completion',
          created: 1,
          model: 'm-1',
          choices: [{ index: 0, message: { role: 'assistant', content: '  ok \n' }, finish_reason: 'stop' }],
        });
      }
      if (url.pathname === '/v1/embeddings') {
        return Response.json({
          object: 'list',
          model: 'm-1',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  fixtureUrl = `http://127.0.0.1:${fixture.port}`;
});

afterAll(() => {
  fixture?.stop(true);
});

beforeEach(() => {
  recorded = [];
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-cli-'));
});

afterEach(() => {
  rmSync(runtimeDir, { recursive: true, force: true });
});

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(...args: string[]): Promise<CliRun> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: runtimeDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: runtimeDir,
      EMBERSYNTH_DISABLE_USAGE: '1',
      LLAMACTL_USAGE_DIR: join(runtimeDir, 'usage'),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function writeConfig(config: Record<string, unknown>, name = 'cli-fixture.yaml'): string {
  const path = join(runtimeDir, name);
  writeFileSync(path, stringifyYaml(config));
  return path;
}

function node(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    label: `Label ${id}`,
    endpoint: fixtureUrl,
    capabilities: ['reasoning'],
    tags: ['local'],
    modelId: 'm-1',
    priority: 5,
    ...extra,
  };
}

describe('cli dispatch', () => {
  for (const args of [['help'], ['--help'], ['-h'], []]) {
    test(`${args.length > 0 ? args.join(' ') : 'no command'} prints the usage and exits 0`, async () => {
      const run = await runCli(...args);

      expect(run.code).toBe(0);
      expect(run.stdout.startsWith('embersynth CLI\n')).toBe(true);
      expect(run.stdout).toContain('  check-config        Validate configuration file');
      expect(run.stdout).toContain('  --config <path>     Path to config file (default: auto-detect)');
      expect(run.stderr).toBe('');
    });
  }

  test('the usage documents the exit status of check-config and test-node', async () => {
    const run = await runCli('help');

    expect(run.stdout).toContain(
      [
        'Exit status:',
        '  check-config        1 when the config has errors',
        '  test-node <id>      1 when any probe (health, inference, embedding) fails',
      ].join('\n'),
    );
  });

  test('an unknown command names it on stderr, prints the usage and exits 1', async () => {
    const run = await runCli('frobnicate');

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Unknown command: frobnicate');
    expect(run.stdout.startsWith('embersynth CLI\n')).toBe(true);
  });
});

describe('cli config loading', () => {
  test('a --config path that does not exist fails with the loader message and exit 1', async () => {
    const missing = join(runtimeDir, 'nope.yaml');

    const run = await runCli('list-nodes', '--config', missing);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`Failed to load config: Config file not found: ${missing}`);
    expect(run.stdout).toBe('');
  });

  test('without --config the CLI reads ./embersynth.yaml from the working directory', async () => {
    writeConfig({ nodes: [node('from-cwd')] }, 'embersynth.yaml');

    const run = await runCli('list-nodes');

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('  from-cwd\n');
  });
});

describe('cli check-config', () => {
  test('a clean config passes with its summary and exit 0', async () => {
    const path = writeConfig({ nodes: [node('a')] });

    const run = await runCli('check-config', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      [
        'Config Validation',
        '═══════════════════════════════════════',
        'Nodes: 1',
        'Profiles: 4',
        'Synthetic Models: 4',
        'Capabilities: reasoning',
        '',
        'All checks passed.',
        '',
      ].join('\n'),
    );
  });

  test('warnings alone keep the config valid and exit 0', async () => {
    const path = writeConfig({
      nodes: [
        node('eyes', { capabilities: ['vision'], modelId: undefined }),
        node('bare', { capabilities: [] }),
        node('sleeper', { enabled: false }),
      ],
    });

    const run = await runCli('check-config', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Capabilities: vision\n');
    expect(run.stdout).toContain(
      [
        'Warnings (3):',
        '  [!] Node "eyes" has no modelId (will use "default")',
        '  [!] Node "bare" has no capabilities defined',
        '  [!] No enabled node provides "reasoning" capability — most requests will fail',
        '',
        'Config is valid (with warnings).',
      ].join('\n'),
    );
    expect(run.stdout).not.toContain('Errors (');
  });

  test('errors are listed before warnings, the verdict says so and the exit code is 1', async () => {
    const path = writeConfig({
      nodes: [node('a', { endpoint: '' }), node('b', { capabilities: [] })],
      profiles: [
        { id: 'auto', label: 'Automatic' },
        { id: 'fast', label: 'Fast' },
        { id: 'fast', label: 'Fast again' },
        { id: 'private', label: 'Private' },
        { id: 'vision', label: 'Vision' },
      ],
      syntheticModels: { 'fusion-x': 'ghost' },
    });

    const run = await runCli('check-config', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain(
      [
        'Errors (3):',
        '  [x] Node "a" has no endpoint',
        '  [x] Duplicate profile ID: fast',
        '  [x] Synthetic model "fusion-x" maps to unknown profile "ghost"',
        '',
        'Warnings (1):',
        '  [!] Node "b" has no capabilities defined',
        '',
        'Config has errors.',
      ].join('\n'),
    );
  });

  test('a node id defined twice is an error and exits 1, and the loader still warns', async () => {
    const path = writeConfig({
      nodes: [node('dup'), node('other'), node('dup', { label: 'Second' }), node('dup', { label: 'Third' })],
    });

    const run = await runCli('check-config', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain('Nodes: 2\n');
    expect(run.stdout).toContain(
      ['Errors (2):', '  [x] Duplicate node ID: dup', '  [x] Duplicate node ID: dup', '', 'Config has errors.'].join(
        '\n',
      ),
    );
    expect(run.stderr).toContain('Duplicate node ID: \\"dup\\" — later definition will be dropped');
  });

  test('with no enabled capabilities the summary reads (none)', async () => {
    const path = writeConfig({ nodes: [node('off', { enabled: false })] });

    const run = await runCli('check-config', '--config', path);

    expect(run.stdout).toContain('Capabilities: (none)\n');
    expect(run.stdout).toContain('Config is valid (with warnings).');
    expect(run.code).toBe(0);
  });
});

describe('cli check-config on the shipped example configs', () => {
  const configDir = resolve(import.meta.dir, '..', 'config');
  const examples = [
    join(configDir, 'embersynth.example.yaml'),
    ...readdirSync(join(configDir, 'examples'))
      .filter((name) => name.endsWith('.yaml'))
      .sort()
      .map((name) => join(configDir, 'examples', name)),
  ];

  for (const example of examples) {
    test(`${relative(configDir, example)} passes with exit 0`, async () => {
      const run = await runCli('check-config', '--config', example);

      expect(run.stdout).not.toContain('Errors (');
      expect(run.code).toBe(0);
    });
  }

  test('an example that replaces the profiles lists only the synthetic models it can route', async () => {
    const run = await runCli('list-profiles', '--config', join(configDir, 'examples', 'private-only.yaml'));

    expect(run.code).toBe(0);
    expect(run.stdout.endsWith('Synthetic Model Mapping\n───────────────────────────────────────\n  fusion-private → private\n')).toBe(
      true,
    );
  });
});

describe('cli list-nodes and list-profiles', () => {
  test('list-nodes prints every node, with (default) for a missing model and the enabled state', async () => {
    const path = writeConfig({
      nodes: [
        node('a', { tags: ['local', 'gpu'], priority: 2 }),
        node('b', { enabled: false, modelId: undefined, providerType: 'generic-http' }),
      ],
    });

    const run = await runCli('list-nodes', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      [
        'Configured Nodes',
        '═══════════════════════════════════════',
        '  a',
        '    Label: Label a',
        `    Endpoint: ${fixtureUrl}`,
        '    Provider: openai-compatible',
        '    Model: m-1',
        '    Capabilities: reasoning',
        '    Tags: local, gpu',
        '    Priority: 2',
        '    Status: enabled',
        '',
        '  b',
        '    Label: Label b',
        `    Endpoint: ${fixtureUrl}`,
        '    Provider: generic-http',
        '    Model: (default)',
        '    Capabilities: reasoning',
        '    Tags: local',
        '    Priority: 5',
        '    Status: disabled',
        '',
        '',
      ].join('\n'),
    );
  });

  test('list-profiles prints only the set profile fields, then the synthetic model mapping', async () => {
    const path = writeConfig({
      nodes: [node('a')],
      profiles: [
        {
          id: 'auto',
          label: 'Automatic',
          description: 'Balanced routing',
          requiredTags: ['private'],
          excludedTags: ['cloud', 'paid'],
          maxStages: 2,
          synthesisRequired: true,
        },
        { id: 'fast', label: 'Fast' },
        { id: 'private', label: 'Private' },
        { id: 'vision', label: 'Vision' },
      ],
      syntheticModels: { 'fusion-fast': 'auto' },
    });

    const run = await runCli('list-profiles', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      [
        'Routing Profiles',
        '═══════════════════════════════════════',
        '  auto: Automatic',
        '    Balanced routing',
        '    Required tags: private',
        '    Excluded tags: cloud, paid',
        '    Max stages: 2',
        '    Synthesis: required',
        '',
        '  fast: Fast',
        '',
        '  private: Private',
        '',
        '  vision: Vision',
        '',
        'Synthetic Model Mapping',
        '───────────────────────────────────────',
        '  fusion-auto → auto',
        '  fusion-fast → auto',
        '  fusion-private → private',
        '  fusion-vision → vision',
        '',
      ].join('\n'),
    );
  });
});

describe('cli test-node', () => {
  test('without a node id it prints the usage line and exits 1', async () => {
    const run = await runCli('test-node');

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Usage: test-node <node-id>');
  });

  test('a flag in the node id position is not taken as an id', async () => {
    const path = writeConfig({ nodes: [node('a')] });

    const run = await runCli('test-node', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Usage: test-node <node-id>');
    expect(recorded).toEqual([]);
  });

  test('an unknown node id lists the configured ids and exits 1', async () => {
    const path = writeConfig({ nodes: [node('a'), node('b')] });

    const run = await runCli('test-node', 'ghost', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Node "ghost" not found. Available: a, b');
    expect(recorded).toEqual([]);
  });

  test('a node whose provider has no adapter is reported after its details and exits 1', async () => {
    const path = writeConfig({ nodes: [node('odd', { providerType: 'carrier-pigeon' })] });

    const run = await runCli('test-node', 'odd', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain('  Provider: carrier-pigeon\n');
    expect(run.stderr).toContain('No adapter for provider type: carrier-pigeon');
    expect(recorded).toEqual([]);
  });

  test('a reachable node gets the health, inference and embedding probes', async () => {
    const path = writeConfig({ nodes: [node('probe', { capabilities: ['reasoning', 'embedding'] })] });

    const run = await runCli('test-node', 'probe', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      [
        'Testing node: probe',
        '───────────────────────────────────────',
        '  Label: Label probe',
        `  Endpoint: ${fixtureUrl}`,
        '  Provider: openai-compatible',
        '  Model: m-1',
        '  Capabilities: reasoning, embedding',
        '  Tags: local',
        '  Enabled: true',
        '',
        'Health check...',
        '  State: healthy',
      ].join('\n'),
    );
    expect(run.stdout).toContain('Inference test...\n  Response: "ok"\n');
    expect(run.stdout).toContain('  Finish reason: stop\n');
    expect(run.stdout).toContain('Embedding test...\n  Dimensions: 3\n');
    expect(run.stdout.endsWith('\nAll probes passed.\n')).toBe(true);
    expect(recorded.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/health',
      'POST /v1/chat/completions',
      'POST /v1/embeddings',
    ]);
    expect(recorded[1]?.body).toEqual({
      model: 'm-1',
      messages: [{ role: 'user', content: 'Reply with exactly: "ok"' }],
      temperature: 0,
      max_tokens: 10,
      stream: false,
    });
    expect(recorded[2]?.body).toEqual({ model: 'm-1', input: ['test'] });
  });

  test('a node with neither reasoning, vision nor embedding gets the health check only', async () => {
    const path = writeConfig({ nodes: [node('mem', { capabilities: ['memory'] })] });

    const run = await runCli('test-node', 'mem', '--config', path);

    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain('Inference test...');
    expect(run.stdout).not.toContain('Embedding test...');
    expect(run.stdout.endsWith('\nAll probes passed.\n')).toBe(true);
    expect(recorded.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /v1/health']);
  });

  test('a failed health check exits 1 and names the probe', async () => {
    const path = writeConfig({ nodes: [node('down', { endpoint: `${fixtureUrl}/sick`, capabilities: ['memory'] })] });

    const run = await runCli('test-node', 'down', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain('Health check...\n  State: unhealthy\n');
    expect(run.stdout.endsWith('\nProbes failed: health\n')).toBe(true);
    expect(recorded.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /sick/v1/health']);
  });

  test('failed inference and embedding probes exit 1 after every probe has run', async () => {
    const path = writeConfig({
      nodes: [node('half', { endpoint: `${fixtureUrl}/no-infer`, capabilities: ['reasoning', 'embedding'] })],
    });

    const run = await runCli('test-node', 'half', '--config', path);

    expect(run.code).toBe(1);
    expect(run.stdout).toContain('Health check...\n  State: healthy\n');
    expect(run.stdout).toContain('Inference test...\n  Failed: ');
    expect(run.stdout).toContain('Embedding test...\n  Failed: ');
    expect(run.stdout.endsWith('\nProbes failed: inference, embedding\n')).toBe(true);
    const paths = recorded.map((r) => `${r.method} ${r.path}`);
    expect(paths[0]).toBe('GET /no-infer/v1/health');
    expect(paths).toContain('POST /no-infer/v1/chat/completions');
    expect(paths).toContain('POST /no-infer/v1/embeddings');
  });
});

describe('cli status', () => {
  test('prints the config summary and one health line per node', async () => {
    const path = writeConfig({
      server: { host: '127.0.0.1', port: 7811 },
      nodes: [
        node('up'),
        node('sick', { endpoint: `${fixtureUrl}/sick` }),
        node('off', { enabled: false }),
        node('pigeon', { providerType: 'carrier-pigeon' }),
      ],
    });

    const run = await runCli('status', '--config', path);

    expect(run.code).toBe(0);
    const lines = run.stdout.split('\n');
    expect(lines.slice(0, 9)).toEqual([
      'EmberSynth Status',
      '═══════════════════════════════════════',
      'Server: 127.0.0.1:7811',
      'Nodes: 4 configured, 3 enabled',
      'Profiles: auto, fast, private, vision',
      'Models: fusion-auto, fusion-fast, fusion-private, fusion-vision',
      '',
      'Node Health:',
      '───────────────────────────────────────',
    ]);
    expect(lines[9]).toMatch(/^ {2}\[\+\] up \(reasoning\) — healthy — (\d+ms|n\/a)$/);
    expect(lines[10]).toMatch(/^ {2}\[x\] sick \(reasoning\) — unhealthy — (\d+ms|n\/a)$/);
    expect(lines.slice(11)).toEqual(['  off: [disabled]', '  pigeon: [no adapter: carrier-pigeon]', '']);
    expect(recorded.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /v1/health', 'GET /sick/v1/health']);
  });
});
