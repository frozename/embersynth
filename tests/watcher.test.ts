import { describe, test, expect, afterAll } from 'bun:test';
import { writeFileSync, unlinkSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ConfigWatcher } from '../src/config/watcher.js';
import type { EmberSynthConfig } from '../src/types/index.js';

const VALID_CONFIG = `
server:
  host: 127.0.0.1
  port: 7777

nodes:
  - id: test-node
    label: Test Node
    endpoint: http://localhost:8080
    capabilities:
      - reasoning
    tags:
      - local

profiles:
  - id: auto
    label: Automatic
`;

const UPDATED_CONFIG = `
server:
  host: 127.0.0.1
  port: 7777

nodes:
  - id: test-node
    label: Test Node
    endpoint: http://localhost:8080
    capabilities:
      - reasoning
    tags:
      - local
  - id: second-node
    label: Second Node
    endpoint: http://localhost:8081
    capabilities:
      - vision
    tags:
      - local

profiles:
  - id: auto
    label: Automatic
`;

const INVALID_YAML = `
server:
  host: 127.0.0.1
  port: not_a_number
nodes: [[[invalid
`;

// Create a temp directory for all test files
const tmpDir = mkdtempSync(join(tmpdir(), 'embersynth-watcher-'));
const tempFiles: string[] = [];

function makeTempConfig(content: string): string {
  const path = join(tmpDir, `config-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(path, content);
  tempFiles.push(path);
  return path;
}

afterAll(() => {
  for (const f of tempFiles) {
    try { unlinkSync(f); } catch {}
  }
});

const TIMED_OUT = Symbol('timed out');

/**
 * Write `content` to `path` until `changed` settles, and return its value.
 * fs.watch arms asynchronously on some platforms, so a write made right after
 * watch() returns can go unreported; a later write is then reported. Each
 * write waits up to `retryMs` for the callback, and the whole wait is bounded
 * by `timeoutMs`, so the test fails with a clear error instead of hanging.
 */
async function writeUntilChanged<T>(
  path: string,
  content: string,
  changed: Promise<T>,
  { retryMs = 250, timeoutMs = 5_000 }: { retryMs?: number; timeoutMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    writeFileSync(path, content);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), Math.min(retryMs, Math.max(0, deadline - Date.now())));
    });
    const result = await Promise.race([changed, wait]);
    clearTimeout(timer);
    if (result !== TIMED_OUT) return result;
  }
  throw new Error(`ConfigWatcher did not report a change to ${path} within ${timeoutMs} ms`);
}

describe('ConfigWatcher', () => {
  test('calls onChange when file changes', async () => {
    const configPath = makeTempConfig(VALID_CONFIG);
    let callCount = 0;
    let reportChange: (config: EmberSynthConfig) => void = () => {};
    const changed = new Promise<EmberSynthConfig>((resolve) => {
      reportChange = resolve;
    });

    const watcher = new ConfigWatcher(configPath, (config) => {
      callCount++;
      reportChange(config);
    }, 50); // short debounce for faster test

    watcher.start();
    try {
      const receivedConfig = await writeUntilChanged(configPath, UPDATED_CONFIG, changed);

      expect(callCount).toBeGreaterThanOrEqual(1);
      expect(receivedConfig.nodes.length).toBe(2);
      expect(receivedConfig.nodes.map((n) => n.id)).toEqual(['test-node', 'second-node']);
    } finally {
      watcher.stop();
    }
  }, 10_000);

  test('debounces rapid changes', async () => {
    const configPath = makeTempConfig(VALID_CONFIG);
    let callCount = 0;

    const watcher = new ConfigWatcher(configPath, () => {
      callCount++;
    }, 100); // 100ms debounce

    watcher.start();

    // Fire 5 rapid changes
    for (let i = 0; i < 5; i++) {
      writeFileSync(configPath, VALID_CONFIG + `\n# change ${i}\n`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Wait for debounce to settle
    await new Promise((resolve) => setTimeout(resolve, 400));

    watcher.stop();

    // Should have debounced to 1 call (or at most 2 if a boundary was hit)
    expect(callCount).toBeGreaterThanOrEqual(1);
    expect(callCount).toBeLessThanOrEqual(2);
  });

  test('survives invalid YAML without crashing', async () => {
    const configPath = makeTempConfig(VALID_CONFIG);
    let callCount = 0;

    const watcher = new ConfigWatcher(configPath, () => {
      callCount++;
    }, 50);

    watcher.start();

    // Write invalid yaml
    writeFileSync(configPath, INVALID_YAML);

    // Wait for debounce + processing
    await new Promise((resolve) => setTimeout(resolve, 300));

    watcher.stop();

    // onChange should NOT have been called since the config is invalid
    expect(callCount).toBe(0);
  });

  test('stop() prevents further callbacks', async () => {
    const configPath = makeTempConfig(VALID_CONFIG);
    let callCount = 0;

    const watcher = new ConfigWatcher(configPath, () => {
      callCount++;
    }, 50);

    watcher.start();
    watcher.stop();

    // Modify file after stop
    writeFileSync(configPath, UPDATED_CONFIG);

    // Wait well beyond debounce
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(callCount).toBe(0);
  });
});
