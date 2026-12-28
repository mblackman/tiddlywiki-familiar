import { describe, expect, it } from "vitest";
import { readSseStream } from "../../src/providers/sse";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    }
  });
}

describe("readSseStream", () => {
  it("parses events split across arbitrary chunk boundaries and CRLF", async () => {
    const events: Array<{ event?: string; data: string }> = [];
    const stream = streamFromChunks([
      "data: {\"text\":\"hel",
      "lo\"}\r\n\r\nevent: delta\ndata: {\"text\":\" world\"}\n\n",
      "data: [DONE]\n\n"
    ]);
    await readSseStream(stream, (e) => events.push(e));
    expect(events).toEqual([
      { event: undefined, data: '{"text":"hello"}' },
      { event: "delta", data: '{"text":" world"}' },
      { event: undefined, data: "[DONE]" }
    ]);
  });

  it("aborts cleanly when AbortSignal fires", async () => {
    const controller = new AbortController();
    controller.abort();
    const stream = streamFromChunks(["data: {\"a\":1}\n\n"]);
    await expect(readSseStream(stream, () => {}, controller.signal)).rejects.toMatchObject({
      name: "AbortError"
    });
  });
});
