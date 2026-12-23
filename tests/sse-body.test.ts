import { describe, test, expect } from 'bun:test';
import { toSseBody } from '../src/api/sse-body.js';

const encoder = new TextEncoder();

/**
 * Pull-driven like the executor and /v1/responses producers: one chunk per
 * pull, then a failure (an upstream truncation) when `failure` is set. Every
 * step is microtask work, so a consumer reading eagerly sees the chunks and
 * the failure in the same turn.
 */
function scriptedSource(
  chunks: string[],
  failure: Error | null,
  onCancel?: (reason: unknown) => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
        return;
      }
      if (failure) controller.error(failure);
      else controller.close();
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<{ text: string; error: unknown }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let error: unknown = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    error = err;
  }
  return { text, error };
}

describe('toSseBody', () => {
  test('passes a complete stream through unchanged and reports no failure', async () => {
    const failures: unknown[] = [];
    const body = toSseBody(scriptedSource(['data: a\n\n', 'data: [DONE]\n\n'], null), (err) => {
      failures.push(err);
    });

    const { text, error } = await drain(body);

    expect(error).toBeNull();
    expect(text).toBe('data: a\n\ndata: [DONE]\n\n');
    expect(failures).toEqual([]);
  });

  test('ends cleanly after every chunk the source produced before it failed', async () => {
    const truncation = new Error('truncated');
    const failures: unknown[] = [];
    const body = toSseBody(scriptedSource(['data: a\n\n', 'data: b\n\n'], truncation), (err) => {
      failures.push(err);
    });

    const { text, error } = await drain(body);

    expect(error).toBeNull();
    expect(text).toBe('data: a\n\ndata: b\n\n');
    expect(failures).toEqual([truncation]);
  });

  test('cancelling the body cancels the source with the same reason', async () => {
    const reasons: unknown[] = [];
    const body = toSseBody(scriptedSource(['data: a\n\n', 'data: b\n\n'], null, (reason) => {
      reasons.push(reason);
    }), () => {});

    const reader = body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: a\n\n');

    await reader.cancel('client gone');

    expect(reasons).toEqual(['client gone']);
    expect((await reader.read()).done).toBe(true);
  });

  test('a Bun.serve client receives the status, every chunk and a clean end', async () => {
    const failures: unknown[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        const body = toSseBody(
          scriptedSource(['data: a\n\n', 'data: b\n\n'], new Error('truncated')),
          (err) => {
            failures.push(err);
          },
        );
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });

    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      const { text, error } = await drain(res.body!);

      expect(res.status).toBe(200);
      expect(error).toBeNull();
      expect(text).toBe('data: a\n\ndata: b\n\n');
      expect(failures).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });
});
