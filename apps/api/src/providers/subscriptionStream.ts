/** Parse SSE frames, including a split CRLF and final non-blank frame. */
export async function* subscriptionEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decode = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf += decode.decode(value, { stream: !done });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buf);
        if (!match && !done) break;
        if (!buf.length) break;
        const frame = match ? buf.slice(0, match.index) : buf;
        buf = match ? buf.slice(match.index + match[0].length) : '';
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) yield data;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
