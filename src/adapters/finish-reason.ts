/**
 * The finish_reason embersynth reports for a buffered response (#11). An upstream
 * value always wins, so length, content_filter and provider-specific reasons reach
 * the client unchanged. One is derived only when the upstream gives none (missing,
 * null or empty): tool_calls when the response carries at least one tool call,
 * otherwise stop. An empty tool-call array counts as no tool calls.
 */
export function resolveFinishReason(
  upstream: string | null | undefined,
  toolCalls: readonly unknown[] | null | undefined,
): string {
  if (upstream) {
    return upstream;
  }
  return Array.isArray(toolCalls) && toolCalls.length > 0 ? 'tool_calls' : 'stop';
}
