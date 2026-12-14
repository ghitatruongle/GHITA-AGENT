/**
 * Shared SSE frame reader for provider stream adapters.
 *
 * Every provider used to hand-roll the same decode loop (create a TextDecoder,
 * accumulate a string buffer, split on newline, pop the trailing partial, then
 * walk the `data: ` lines). That duplication meant nine copies of the same
 * off-by-one hazards. This module is the single place that turns a
 * ReadableStreamDefaultReader into whole `data:` payload strings; provider
 * specific parsing stays in each adapter.
 */

export interface SseFrameReaderOptions {
  /** Maximum characters held in the partial-line buffer before giving up. */
  maxBufferChars?: number;
}

const DEFAULT_MAX_BUFFER_CHARS = 1_000_000;

/**
 * Yield every complete SSE `data: ` payload from an HTTP response body.
 *
 * Comment lines (`:keep-alive`), blank lines, `event:` lines and
 * `[DONE]` sentinels are handled by callers — this reader yields the raw text
 * after `data: ` so each provider keeps its own semantics.
 */
export async function* readSseDataLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: SseFrameReaderOptions = {},
): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder();
  const maxChars = options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      // Flush any trailing line that arrived without a newline.
      const tail = buffer.trim();
      buffer = '';
      if (tail.startsWith('data: ')) yield tail.slice(6);
      return;
    }

    buffer += decoder.decode(value, { stream: true });
    if (buffer.length > maxChars) {
      throw new Error(
        `SSE frame exceeded ${maxChars} characters without a newline; aborting to avoid unbounded buffering.`,
      );
    }

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      yield trimmed.slice(6);
    }
  }
}

/** Build a reader from a Response, or throw when the body is missing. */
export function sseReaderFrom(
  response: Response,
): ReadableStreamDefaultReader<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');
  return reader;
}
