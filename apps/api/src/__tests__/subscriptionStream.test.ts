import { describe, expect, it } from 'vitest';
import { subscriptionEvents } from '../providers/subscriptionStream.js';

describe('subscription event stream', () => {
  it('handles split UTF-8/CRLF and a final frame without blank separator', async () => {
    const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: Я\r\ndata: два\r\n\r\ndata: [DONE]');
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    });
    const data: string[] = [];
    for await (const event of subscriptionEvents(stream)) data.push(event);
    expect(data).toEqual(['Я\nдва', '[DONE]']);
  });
});
