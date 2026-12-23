import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { OpenAICompatibleAdapter } from '../src/adapters/openai-compatible.js';
import type { AdapterRequest, ChatMessage, EvidenceBundle, NodeDefinition } from '../src/types/index.js';
import type { ToolCall } from '../src/types/tools.js';

// Pins the embersynth side of OpenAICompatibleAdapter (src/adapters/openai-compatible.ts):
// the chat body it hands to Nova (model fallback, optional fields, evidence injection and
// systemPromptOverride merging), the auth it maps onto headers, the chat and embedding
// response mapping, and how checkHealth maps the probe result. globalThis.fetch is swapped
// for a recording fake that settles at once (no network, no timers) and is put back in
// afterEach. EMBERSYNTH_DISABLE_USAGE keeps the usage sink from writing anywhere.

function makeNode(overrides: Partial<NodeDefinition> = {}): NodeDefinition {
  return {
    id: 'oa-node',
    label: 'OpenAI-compatible node',
    endpoint: 'http://oa.local:9100',
    transport: 'http',
    enabled: true,
    capabilities: ['reasoning'],
    tags: ['local'],
    auth: { type: 'bearer', token: 'tok-5512' },
    health: { endpoint: '/ready', intervalMs: 30000, timeoutMs: 5000, unhealthyAfter: 3 },
    timeout: { requestMs: 120000, connectMs: 5000 },
    priority: 10,
    providerType: 'openai-compatible',
    modelId: 'model-7b',
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string | undefined;
}

type Reply = () => Promise<Response>;

const realFetch = globalThis.fetch;
const originalDisableUsage = process.env.EMBERSYNTH_DISABLE_USAGE;
let calls: FetchCall[] = [];
let reply: Reply = () => Promise.resolve(chatReply());

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function chatReply(message: Record<string, unknown> = { role: 'assistant', content: 'ok' }, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({
    id: 'cmpl-31',
    object: 'chat.completion',
    created: 1,
    model: 'model-7b',
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    ...extra,
  });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function installFakeFetch(): void {
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: urlOf(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return reply();
  };
  globalThis.fetch = Object.assign(impl, { preconnect: realFetch.preconnect.bind(realFetch) });
}

function onlyCall(): FetchCall {
  expect(calls.length).toBe(1);
  const call = calls[0];
  if (call === undefined) throw new Error('fetch was not called');
  return call;
}

function sentBody(call: FetchCall): Record<string, unknown> {
  const parsed: unknown = JSON.parse(call.body ?? 'null');
  if (typeof parsed !== 'object' || parsed === null) throw new Error('request body is not a JSON object');
  return parsed as Record<string, unknown>;
}

function sentMessages(): ChatMessage[] {
  return sentBody(onlyCall()).messages as ChatMessage[];
}

function evidenceOf(...items: Array<{ nodeId: string; capability: 'vision' | 'memory' | 'retrieval'; content: string }>): EvidenceBundle {
  return {
    planId: 'plan-9',
    items: items.map((item, i) => ({
      stageIndex: i,
      nodeId: item.nodeId,
      capability: item.capability,
      content: item.content,
      durationMs: 4,
      timestamp: 1700000000000 + i,
    })),
    totalDurationMs: 8,
  };
}

const twoItemEvidence = evidenceOf(
  { nodeId: 'vision-node', capability: 'vision', content: 'a red bicycle' },
  { nodeId: 'memory-node', capability: 'memory', content: 'it belongs to the courier' },
);

const evidenceSection =
  '## Evidence from prior stages:\n' +
  '[vision from vision-node]:\na red bicycle\n\n' +
  '[memory from memory-node]:\nit belongs to the courier';

beforeEach(() => {
  calls = [];
  reply = () => Promise.resolve(chatReply());
  process.env.EMBERSYNTH_DISABLE_USAGE = '1';
  installFakeFetch();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (originalDisableUsage === undefined) delete process.env.EMBERSYNTH_DISABLE_USAGE;
  else process.env.EMBERSYNTH_DISABLE_USAGE = originalDisableUsage;
});

describe('OpenAICompatibleAdapter.sendRequest request building', () => {
  test('POSTs to <endpoint>/v1/chat/completions with the bearer token and only the set fields', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), { messages: [{ role: 'user', content: 'hi' }] });

    const call = onlyCall();
    expect(call.url).toBe('http://oa.local:9100/v1/chat/completions');
    expect(call.method).toBe('POST');
    expect(call.headers.get('authorization')).toBe('Bearer tok-5512');
    expect(call.headers.get('content-type')).toBe('application/json');
    expect(sentBody(call)).toEqual({
      model: 'model-7b',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    });
  });

  test('the model falls back to "default" when the node has no modelId', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode({ modelId: undefined }), { messages: [{ role: 'user', content: 'hi' }] });

    expect(sentBody(onlyCall()).model).toBe('default');
  });

  test('maps temperature, maxTokens, tools and toolChoice, keeping a zero temperature', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const request: AdapterRequest = {
      messages: [{ role: 'user', content: 'weather?' }],
      temperature: 0,
      maxTokens: 48,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      toolChoice: { type: 'function', function: { name: 'lookup' } },
    };

    await adapter.sendRequest(makeNode(), request);

    expect(sentBody(onlyCall())).toEqual({
      model: 'model-7b',
      messages: [{ role: 'user', content: 'weather?' }],
      temperature: 0,
      max_tokens: 48,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      stream: false,
    });
  });

  test('header auth sends the configured header and keeps its value out of Authorization', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const node = makeNode({ auth: { type: 'header', headerName: 'X-Api-Key', headerValue: 'key-8841' } });

    await adapter.sendRequest(node, { messages: [{ role: 'user', content: 'hi' }] });

    const headers = onlyCall().headers;
    expect(headers.get('x-api-key')).toBe('key-8841');
    expect(headers.get('authorization') ?? '').not.toContain('key-8841');
  });

  test('header auth without a headerValue sends no custom header', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const node = makeNode({ auth: { type: 'header', headerName: 'X-Api-Key' } });

    await adapter.sendRequest(node, { messages: [{ role: 'user', content: 'hi' }] });

    expect(onlyCall().headers.has('x-api-key')).toBe(false);
  });

  test('a bearer token on a header-auth node is not sent', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const node = makeNode({ auth: { type: 'header', token: 'tok-unused', headerName: 'X-Api-Key', headerValue: 'key-8841' } });

    await adapter.sendRequest(node, { messages: [{ role: 'user', content: 'hi' }] });

    expect(onlyCall().headers.get('authorization') ?? '').not.toContain('tok-unused');
  });
});

describe('OpenAICompatibleAdapter evidence injection', () => {
  test('without a system message, evidence becomes a new leading system message', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [{ role: 'user', content: 'whose bike?' }],
      evidence: twoItemEvidence,
    });

    expect(sentMessages()).toEqual([
      { role: 'system', content: evidenceSection },
      { role: 'user', content: 'whose bike?' },
    ]);
  });

  test('a string system message gets the evidence appended after a blank line', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [
        { role: 'user', content: 'first' },
        { role: 'system', content: 'be brief' },
        { role: 'system', content: 'second system' },
      ],
      evidence: twoItemEvidence,
    });

    expect(sentMessages()).toEqual([
      { role: 'user', content: 'first' },
      { role: 'system', content: `be brief\n\n${evidenceSection}` },
      { role: 'system', content: 'second system' },
    ]);
  });

  test('a null system content counts as empty text', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [
        { role: 'system', content: null },
        { role: 'user', content: 'q' },
      ],
      evidence: twoItemEvidence,
    });

    expect(sentMessages()[0]).toEqual({ role: 'system', content: `\n\n${evidenceSection}` });
  });

  test('a content-part system message is flattened to its text parts, then gets the evidence', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'rule one. ' },
            { type: 'image_url', image_url: { url: 'http://img.local/a.png' } },
            { type: 'text', text: 'rule two.' },
          ],
        },
        { role: 'user', content: 'q' },
      ],
      evidence: twoItemEvidence,
    });

    expect(sentMessages()[0]).toEqual({ role: 'system', content: `rule one. rule two.\n\n${evidenceSection}` });
  });

  test('an evidence bundle with no items leaves the messages as they are', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [{ role: 'user', content: 'q' }],
      evidence: { planId: 'plan-0', items: [], totalDurationMs: 0 },
    });

    expect(sentMessages()).toEqual([{ role: 'user', content: 'q' }]);
  });

  test('the caller messages are not changed by the injection', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const messages: ChatMessage[] = [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'q' },
    ];

    await adapter.sendRequest(makeNode(), { messages, evidence: twoItemEvidence });
    await adapter.sendRequest(makeNode(), { messages, evidence: twoItemEvidence });

    expect(messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'q' },
    ]);
    const second = JSON.parse(calls[1]?.body ?? 'null') as { messages: ChatMessage[] };
    expect(second.messages[0]).toEqual({ role: 'system', content: `be brief\n\n${evidenceSection}` });
  });
});

describe('OpenAICompatibleAdapter systemPromptOverride', () => {
  test('without a system message, the override becomes a new leading system message', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [{ role: 'user', content: 'describe' }],
      systemPromptOverride: 'list what you see',
    });

    expect(sentMessages()).toEqual([
      { role: 'system', content: 'list what you see' },
      { role: 'user', content: 'describe' },
    ]);
  });

  test('the override replaces the existing system content', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'describe' },
      ],
      systemPromptOverride: 'list what you see',
    });

    expect(sentMessages()).toEqual([
      { role: 'system', content: 'list what you see' },
      { role: 'user', content: 'describe' },
    ]);
  });

  test('with evidence, the override replaces the system text but keeps the evidence section', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'whose bike?' },
      ],
      evidence: twoItemEvidence,
      systemPromptOverride: 'answer from the evidence',
    });

    expect(sentMessages()).toEqual([
      { role: 'system', content: `answer from the evidence\n\n${evidenceSection}` },
      { role: 'user', content: 'whose bike?' },
    ]);
  });

  test('with evidence and no system message, the override still leads and keeps the evidence', async () => {
    const adapter = new OpenAICompatibleAdapter();

    await adapter.sendRequest(makeNode(), {
      messages: [{ role: 'user', content: 'whose bike?' }],
      evidence: twoItemEvidence,
      systemPromptOverride: 'answer from the evidence',
    });

    expect(sentMessages()).toEqual([
      { role: 'system', content: `answer from the evidence\n\n${evidenceSection}` },
      { role: 'user', content: 'whose bike?' },
    ]);
  });
});

describe('OpenAICompatibleAdapter.sendRequest response mapping', () => {
  test('maps content, tool calls and usage, and keeps the upstream body as raw', async () => {
    const toolCalls: ToolCall[] = [
      { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
    ];
    reply = () =>
      Promise.resolve(
        chatReply(
          { role: 'assistant', content: 'checking', tool_calls: toolCalls },
          { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
        ),
      );
    const adapter = new OpenAICompatibleAdapter();

    const res = await adapter.sendRequest(makeNode(), { messages: [{ role: 'user', content: 'q' }] });

    expect(res.content).toBe('checking');
    expect(res.toolCalls).toEqual(toolCalls);
    expect(res.usage).toEqual({ promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    expect((res.raw as { id?: string }).id).toBe('cmpl-31');
  });

  test('a null content becomes an empty string and a missing usage stays undefined', async () => {
    reply = () => Promise.resolve(chatReply({ role: 'assistant', content: null }));
    const adapter = new OpenAICompatibleAdapter();

    const res = await adapter.sendRequest(makeNode(), { messages: [{ role: 'user', content: 'q' }] });

    expect(res.content).toBe('');
    expect(res.usage).toBeUndefined();
    expect(res.toolCalls).toBeUndefined();
  });

  test('an empty choices array gives empty content and stop', async () => {
    reply = () => Promise.resolve(jsonResponse({ id: 'cmpl-0', object: 'chat.completion', created: 1, model: 'm', choices: [] }));
    const adapter = new OpenAICompatibleAdapter();

    const res = await adapter.sendRequest(makeNode(), { messages: [{ role: 'user', content: 'q' }] });

    expect(res.content).toBe('');
    expect(res.finishReason).toBe('stop');
  });
});

describe('OpenAICompatibleAdapter.sendEmbeddingRequest', () => {
  test('POSTs model and input to <endpoint>/v1/embeddings and maps vectors and usage', async () => {
    reply = () =>
      Promise.resolve(
        jsonResponse({
          object: 'list',
          model: 'embed-1',
          data: [
            { object: 'embedding', index: 0, embedding: [0.5, -0.25] },
            { object: 'embedding', index: 1, embedding: [1, 0] },
          ],
          usage: { prompt_tokens: 6, total_tokens: 6 },
        }),
      );
    const adapter = new OpenAICompatibleAdapter();

    const res = await adapter.sendEmbeddingRequest(makeNode({ modelId: 'embed-1' }), { input: ['alpha', 'beta'] });

    const call = onlyCall();
    expect(call.url).toBe('http://oa.local:9100/v1/embeddings');
    expect(call.method).toBe('POST');
    expect(call.headers.get('authorization')).toBe('Bearer tok-5512');
    expect(sentBody(call)).toEqual({ model: 'embed-1', input: ['alpha', 'beta'] });
    expect(res).toEqual({
      embeddings: [
        [0.5, -0.25],
        [1, 0],
      ],
      usage: { promptTokens: 6, totalTokens: 6 },
    });
  });

  test('a base64 row becomes an empty vector, the model falls back to "default" and a missing usage stays undefined', async () => {
    reply = () =>
      Promise.resolve(
        jsonResponse({
          object: 'list',
          model: 'embed-1',
          data: [
            { object: 'embedding', index: 0, embedding: 'AAAAPw==' },
            { object: 'embedding', index: 1, embedding: [0.1] },
          ],
        }),
      );
    const adapter = new OpenAICompatibleAdapter();

    const res = await adapter.sendEmbeddingRequest(makeNode({ modelId: undefined }), { input: ['a', 'b'] });

    expect(sentBody(onlyCall()).model).toBe('default');
    expect(res.embeddings).toEqual([[], [0.1]]);
    expect(res.usage).toBeUndefined();
  });

  test('a non-ok upstream rejects with an Error that names the node and the status', async () => {
    reply = () => Promise.resolve(new Response('overloaded', { status: 503 }));
    const adapter = new OpenAICompatibleAdapter();

    const pending = adapter.sendEmbeddingRequest(makeNode(), { input: ['a'] });

    await expect(pending).rejects.toBeInstanceOf(Error);
    await expect(pending).rejects.toThrow('oa-node 503: overloaded');
  });
});

describe('OpenAICompatibleAdapter.checkHealth', () => {
  test('GETs <endpoint>/v1<health.endpoint> and reports healthy with zero failures', async () => {
    reply = () => Promise.resolve(jsonResponse({ status: 'ok' }));
    const adapter = new OpenAICompatibleAdapter();

    const status = await adapter.checkHealth(makeNode());

    const call = onlyCall();
    expect(call.url).toBe('http://oa.local:9100/v1/ready');
    expect(call.method).toBe('GET');
    expect(status.nodeId).toBe('oa-node');
    expect(status.state).toBe('healthy');
    expect(status.consecutiveFailures).toBe(0);
    expect(typeof status.lastSuccess).toBe('number');
    expect(typeof status.latencyMs).toBe('number');
    expect(status.error).toBeUndefined();
  });

  test('without a health endpoint the probe goes to /v1/health', async () => {
    reply = () => Promise.resolve(jsonResponse({ status: 'ok' }));
    const adapter = new OpenAICompatibleAdapter();

    await adapter.checkHealth(makeNode({ health: { intervalMs: 30000, timeoutMs: 5000 } }));

    expect(onlyCall().url).toBe('http://oa.local:9100/v1/health');
  });

  for (const status of [404, 503]) {
    test(`an HTTP ${status} probe is unhealthy with one failure and the status as the error`, async () => {
      reply = () => Promise.resolve(new Response('no', { status }));
      const adapter = new OpenAICompatibleAdapter();

      const health = await adapter.checkHealth(makeNode());

      expect(health.nodeId).toBe('oa-node');
      expect(health.state).toBe('unhealthy');
      expect(health.consecutiveFailures).toBe(1);
      expect(health.lastSuccess).toBeUndefined();
      expect(health.error).toBe(`HTTP ${status}`);
    });
  }

  test('a fetch that rejects is unhealthy and carries the rejection message', async () => {
    reply = () => Promise.reject(new Error('connect ECONNREFUSED'));
    const adapter = new OpenAICompatibleAdapter();

    const health = await adapter.checkHealth(makeNode());

    expect(health.state).toBe('unhealthy');
    expect(health.consecutiveFailures).toBe(1);
    expect(health.error).toBe('connect ECONNREFUSED');
  });
});
