export interface SseEvent {
  event?: string;
  data: string;
}

export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const emitBlock = (rawBlock: string) => {
    const block = rawBlock.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!block.trim()) return;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      onEvent({ event: eventName, data: dataLines.join("\n") });
    }
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) emitBlock(buffer);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, "\n");
      let sepIndex = normalized.indexOf("\n\n");
      if (sepIndex === -1) {
        buffer = normalized;
        continue;
      }
      let cursor = 0;
      while (sepIndex !== -1) {
        emitBlock(normalized.slice(cursor, sepIndex));
        cursor = sepIndex + 2;
        sepIndex = normalized.indexOf("\n\n", cursor);
      }
      buffer = normalized.slice(cursor);
    }
  } finally {
    reader.releaseLock();
  }
}
