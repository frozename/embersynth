import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

// Pins the server entrypoint (src/index.ts) by running it as a subprocess, the way
// `bun run start` does: which config file it loads (argv path or the cwd search), the
// startup log lines, the log level precedence, whether POST /config/reload is wired,
// the optional config watcher, and the SIGTERM/SIGINT shutdown. Every run binds port 0
// on 127.0.0.1, HOME points at a tempdir and usage recording is off. Readiness is the
// "server started" log line plus one /health round trip, so no test sleeps or polls.
// Nodes point at an in-process port-0 fixture server.

const ENTRY = resolve(import.meta.dir, '..', 'src', 'index.ts');

interface LogLine {
  level: string;
  msg: string;
  [key: string]: unknown;
}

let fixture: ReturnType<typeof Bun.serve> | null = null;
let fixtureUrl = '';
let runtimeDir = '';
const running: Server[] = [];

beforeAll(() => {
  fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req: Request): Response {
      const url = new URL(req.url);
      if (url.pathname === '/v1/health') return Response.json({ status: 'ok' });
      return new Response('not found', { status: 404 });
    },
  });
  fixtureUrl = `http://127.0.0.1:${fixture.port}`;
});

afterAll(() => {
  fixture?.stop(true);
});

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'embersynth-entry-'));
});

afterEach(async () => {
  for (const s of running.splice(0)) {
    s.proc.kill('SIGKILL');
    await s.proc.exited;
  }
  rmSync(runtimeDir, { recursive: true, force: true });
});

/** A running entrypoint whose stdout and stderr are parsed line by line as they arrive. */
class Server {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly lines: LogLine[] = [];
  stderr = '';
  private waiters: Array<{ match: (l: LogLine) => boolean; resolve: (l: LogLine) => void }> = [];
  private readonly drained: Promise<void>;

  constructor(args: string[], env: Record<string, string> = {}) {
    this.proc = Bun.spawn([process.execPath, ENTRY, ...args], {
      cwd: runtimeDir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: runtimeDir,
        EMBERSYNTH_DISABLE_USAGE: '1',
        LLAMACTL_USAGE_DIR: join(runtimeDir, 'usage'),
        EMBERSYNTH_EVIDENCE_PATH: join(runtimeDir, 'evidence.jsonl'),
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    running.push(this);
    this.drained = Promise.all([
      this.read(this.proc.stdout as ReadableStream<Uint8Array>, false),
      this.read(this.proc.stderr as ReadableStream<Uint8Array>, true),
    ]).then(() => {});
  }

  private async read(stream: ReadableStream<Uint8Array>, isStderr: boolean): Promise<void> {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      if (isStderr) this.stderr += text;
      buf += text;
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        this.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
    }
    if (buf) this.push(buf);
  }

  private push(raw: string): void {
    let line: LogLine;
    try {
      line = JSON.parse(raw) as LogLine;
    } catch {
      return;
    }
    this.lines.push(line);
    this.waiters = this.waiters.filter((w) => {
      if (!w.match(line)) return true;
      w.resolve(line);
      return false;
    });
  }

  /** Resolve with the first log line named msg; already-seen lines count. */
  waitFor(msg: string): Promise<LogLine> {
    const seen = this.lines.find((l) => l.msg === msg);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolveLine, reject) => {
      this.waiters.push({ match: (l) => l.msg === msg, resolve: resolveLine });
      void this.proc.exited.then(async (code) => {
        await this.drained;
        const found = this.lines.find((l) => l.msg === msg);
        if (found) resolveLine(found);
        else reject(new Error(`exited ${code} before "${msg}"; stderr: ${this.stderr}`));
      });
    });
  }

  /**
   * The bound base URL, from the "server started" line. One /health round trip follows, so
   * the entrypoint has finished its synchronous startup (watcher, signal handlers) before
   * the test goes on: the server only answers once that module code has run.
   */
  async ready(): Promise<string> {
    const started = await this.waitFor('server started');
    const url = started.url as string;
    await fetch(`${url}/health`);
    return url;
  }

  /** Send a signal and wait for the process to exit and its output to drain. */
  async stop(signal: 'SIGTERM' | 'SIGINT' = 'SIGTERM'): Promise<number> {
    this.proc.kill(signal);
    const code = await this.proc.exited;
    await this.drained;
    running.splice(running.indexOf(this), 1);
    return code;
  }

  messages(): string[] {
    return this.lines.map((l) => l.msg);
  }
}

function configYaml(extra: Record<string, unknown> = {}, nodes: string[] = ['n1']): string {
  return stringifyYaml({
    server: { host: '127.0.0.1', port: 0, ...((extra.server as Record<string, unknown>) ?? {}) },
    nodes: nodes.map((id) => ({
      id,
      label: id,
      endpoint: fixtureUrl,
      capabilities: ['reasoning'],
      tags: ['local'],
      modelId: 'm-1',
      priority: 5,
    })),
  });
}

function writeConfig(content: string, name = 'live.yaml'): string {
  const path = join(runtimeDir, name);
  writeFileSync(path, content);
  return path;
}

describe('entrypoint startup', () => {
  test('loads the argv config and logs the counts and synthetic models', async () => {
    writeConfig(configYaml({}, ['n1', 'n2']));
    const server = new Server(['live.yaml']);
    await server.ready();

    const loaded = server.lines.find((l) => l.msg === 'config loaded')!;
    expect(loaded.level).toBe('info');
    expect(loaded.nodes).toBe(2);
    expect(loaded.profiles).toBe(4);
    expect(loaded.syntheticModels).toEqual(['fusion-auto', 'fusion-fast', 'fusion-private', 'fusion-vision']);
    expect(server.messages().indexOf('config loaded')).toBeLessThan(server.messages().indexOf('server started'));

    expect(await server.stop()).toBe(0);
  });

  test('the "server started" line reports the bound port and a reachable url', async () => {
    writeConfig(configYaml());
    const server = new Server(['live.yaml']);
    const url = await server.ready();
    const started = server.lines.find((l) => l.msg === 'server started')!;

    expect(started.host).toBe('127.0.0.1');
    expect(typeof started.port).toBe('number');
    expect(started.port).not.toBe(0);
    expect(url).toBe(`http://127.0.0.1:${started.port}`);
    expect(started.models).toEqual(['fusion-auto', 'fusion-fast', 'fusion-private', 'fusion-vision']);

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { nodes: { total: number; enabled: number } };
    expect(body.nodes).toEqual({ total: 1, enabled: 1 });

    expect(await server.stop()).toBe(0);
  });

  test('a missing argv config path exits non-zero before the server starts', async () => {
    const server = new Server(['missing.yaml']);
    await expect(server.ready()).rejects.toThrow('before "server started"');

    expect(await server.proc.exited).not.toBe(0);
    expect(server.stderr).toContain('Config file not found: missing.yaml');
  });

  test('without an argv path it searches the cwd, ./embersynth.yaml before ./config/embersynth.yaml', async () => {
    writeConfig(configYaml({}, ['top']), 'embersynth.yaml');
    mkdirSync(join(runtimeDir, 'config'));
    writeConfig(configYaml({}, ['nested-a', 'nested-b']), join('config', 'embersynth.yaml'));
    const server = new Server([]);
    const url = await server.ready();

    expect(server.lines.find((l) => l.msg === 'config loaded')!.nodes).toBe(1);
    const reload = await fetch(`${url}/config/reload`, { method: 'POST' });
    expect(reload.status).toBe(200);
    expect(((await reload.json()) as { configPath: string }).configPath).toBe('./embersynth.yaml');

    expect(await server.stop()).toBe(0);
  });

  test('with no config file anywhere it runs the built-in defaults with hot reload disabled', async () => {
    const server = new Server([], { EMBERSYNTH_PORT: '0', EMBERSYNTH_WATCH: 'true' });
    const url = await server.ready();

    expect(server.lines.find((l) => l.msg === 'config loaded')!.nodes).toBe(0);
    const reload = await fetch(`${url}/config/reload`, { method: 'POST' });
    expect(reload.status).toBe(503);
    expect(await reload.json()).toEqual({
      ok: false,
      error: { message: 'Hot reload not enabled for this server', type: 'unavailable' },
    });
    // watch is requested but there is no file to watch
    expect(server.messages()).not.toContain('config watcher started');

    expect(await server.stop()).toBe(0);
  });
});

describe('entrypoint log level', () => {
  test('EMBERSYNTH_LOG_LEVEL wins over server.logLevel', async () => {
    writeConfig(configYaml({ server: { logLevel: 'error' } }));
    const server = new Server(['live.yaml'], { EMBERSYNTH_LOG_LEVEL: 'info' });
    await server.ready();

    expect(server.messages()).toContain('config loaded');
    expect(await server.stop()).toBe(0);
    expect(server.messages()).toContain('shutting down (SIGTERM)');
  });
});

describe('entrypoint hot reload', () => {
  test('POST /config/reload rereads the argv file and swaps the registry', async () => {
    const path = writeConfig(configYaml({}, ['n1']));
    const server = new Server(['live.yaml']);
    const url = await server.ready();

    writeFileSync(path, configYaml({}, ['n1', 'n2']));
    const reload = await fetch(`${url}/config/reload`, { method: 'POST' });
    expect(reload.status).toBe(200);
    const body = (await reload.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      configPath: 'live.yaml',
      nodesBefore: 1,
      nodesAfter: 2,
      added: ['n2'],
      removed: [],
    });

    const health = (await (await fetch(`${url}/health`)).json()) as { nodes: { total: number } };
    expect(health.nodes.total).toBe(2);

    expect(await server.stop()).toBe(0);
  });

  test('a reload of a file that no longer parses is a 500 and keeps the last good nodes', async () => {
    const path = writeConfig(configYaml({}, ['n1']));
    const server = new Server(['live.yaml']);
    const url = await server.ready();

    rmSync(path);
    const reload = await fetch(`${url}/config/reload`, { method: 'POST' });
    expect(reload.status).toBe(500);
    expect(await reload.json()).toMatchObject({
      ok: false,
      nodesBefore: 1,
      nodesAfter: 1,
      error: 'Config file not found: live.yaml',
    });
    const health = (await (await fetch(`${url}/health`)).json()) as { nodes: { total: number } };
    expect(health.nodes.total).toBe(1);

    expect(await server.stop()).toBe(0);
  });

  test('the watcher is off by default', async () => {
    writeConfig(configYaml());
    const server = new Server(['live.yaml']);
    await server.ready();
    expect(await server.stop()).toBe(0);

    expect(server.messages()).not.toContain('config watcher started');
    expect(server.messages()).not.toContain('config watcher stopped');
  });

  for (const [label, yamlWatch, env] of [
    ['EMBERSYNTH_WATCH=true', undefined, { EMBERSYNTH_WATCH: 'true' }],
    ['server.watch: true', true, {}],
  ] as const) {
    test(`${label} starts the watcher on the resolved path and SIGTERM stops it`, async () => {
      writeConfig(configYaml(yamlWatch === undefined ? {} : { server: { watch: yamlWatch } }));
      const server = new Server(['live.yaml'], env);
      await server.ready();

      const started = await server.waitFor('config watcher started');
      expect(started.path).toBe('live.yaml');
      expect(started.debounceMs).toBe(300);

      expect(await server.stop()).toBe(0);
      const msgs = server.messages();
      expect(msgs.indexOf('shutting down (SIGTERM)')).toBeLessThan(msgs.indexOf('config watcher stopped'));
    });
  }
});

describe('entrypoint shutdown', () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    test(`${signal} logs the shutdown and the process exits 0`, async () => {
      writeConfig(configYaml());
      const server = new Server(['live.yaml']);
      await server.ready();

      expect(await server.stop(signal)).toBe(0);
      const last = server.lines.at(-1)!;
      expect(last).toMatchObject({ level: 'info', msg: `shutting down (${signal})` });
    });
  }
});
