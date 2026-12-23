/**
 * HTTP body for a server-sent event stream whose producer can fail part way,
 * typically on an upstream truncation (#3).
 *
 * Bun.serve writes a streamed body to the socket only once the stream stops
 * yielding synchronously available chunks. When the body errors before that
 * write, Bun 1.4 resets the connection and drops everything still buffered,
 * including the status line, and Bun 1.3 ends the body but still drops the
 * chunks it had not written yet. No ordering inside the stream can force the
 * write first, so a producer failure is turned into a clean end here instead.
 * The client receives every event produced before the failure and no terminal
 * event (`data: [DONE]`, a finish_reason chunk, `response.completed`), and the
 * missing terminal event is what tells it the response is incomplete.
 */
export function toSseBody(
  source: ReadableStream<Uint8Array>,
  onError: (err: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (err) {
        onError(err);
        controller.close();
        return;
      }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
