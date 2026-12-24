import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { Mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/loader.js';
import { setLogLevel } from '../src/logger/index.js';

// #22: pin the load-time validation warnings of src/config/loader.ts. They
// never fail the load; each becomes one 'config validation' warn log line.
// currentLevel is module state shared by every test file, so it is set to
// 'info' around each test.

let tempDir = '';
let warnSpy: Mock<typeof console.warn>;

beforeEach(() => {
  setLogLevel('info');
  warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
  tempDir = mkdtempSync(join(tmpdir(), 'es-config-warnings-22-'));
});

afterEach(() => {
  warnSpy.mockRestore();
  setLogLevel('info');
  rmSync(tempDir, { recursive: true, force: true });
});

function load(body: string): ReturnType<typeof loadConfig> {
  const configPath = join(tempDir, 'embersynth.yaml');
  writeFileSync(configPath, body);
  return loadConfig(configPath);
}

/** The warning text of every 'config validation' line written to console.warn. */
function validationWarnings(): string[] {
  return warnSpy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as { msg: string; warning?: string })
    .filter((entry) => entry.msg === 'config validation')
    .map((entry) => String(entry.warning));
}

const node = (fields: string): string => `
nodes:
  - id: n1
    endpoint: http://127.0.0.1:9
    capabilities: [reasoning]
${fields}`;

describe('config loader: validation warnings (#22)', () => {
  test('a valid config logs no validation warning', () => {
    load(node(''));
    expect(validationWarnings()).toEqual([]);
  });

  test('an unknown capability is warned about and kept on the node', () => {
    const config = load(`
nodes:
  - id: n1
    endpoint: http://127.0.0.1:9
    capabilities: [reasoning, telepathy]
`);
    expect(validationWarnings()).toEqual(['Node "n1": unknown capability "telepathy"']);
    expect(config.nodes[0].capabilities).toEqual(['reasoning', 'telepathy'] as never);
  });

  test('an unknown transport is warned about and kept on the node', () => {
    const config = load(node('    transport: grpc\n'));
    expect(validationWarnings()).toEqual(['Node "n1": unknown transport "grpc"']);
    expect(config.nodes[0].transport as string).toBe('grpc');
  });

  test('an unknown auth type is warned about and kept on the node', () => {
    const config = load(node('    auth:\n      type: oauth\n'));
    expect(validationWarnings()).toEqual(['Node "n1": unknown auth type "oauth"']);
    expect(config.nodes[0].auth.type as string).toBe('oauth');
  });

  test('a synthetic model naming an unknown profile is warned about and still mapped', () => {
    const config = load(`${node('')}syntheticModels:
  fusion-ghost: ghost
`);
    expect(validationWarnings()).toEqual(['Synthetic model "fusion-ghost": references unknown profile "ghost"']);
    expect(config.syntheticModels['fusion-ghost']).toBe('ghost');
  });

  test('every problem is reported, in node order then synthetic-model order', () => {
    load(`
nodes:
  - id: a
    endpoint: http://127.0.0.1:9
    capabilities: [psychic]
    transport: ftp
  - id: b
    endpoint: http://127.0.0.1:9
    capabilities: [reasoning]
    auth:
      type: magic
syntheticModels:
  fusion-x: nowhere
`);
    expect(validationWarnings()).toEqual([
      'Node "a": unknown capability "psychic"',
      'Node "a": unknown transport "ftp"',
      'Node "b": unknown auth type "magic"',
      'Synthetic model "fusion-x": references unknown profile "nowhere"',
    ]);
  });

  test('validation warnings are suppressed when the log level is above warn', () => {
    setLogLevel('error');
    load(node('    transport: grpc\n'));
    expect(validationWarnings()).toEqual([]);
  });
});
