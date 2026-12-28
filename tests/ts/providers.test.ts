import { describe, expect, it, vi } from "vitest";
import { GeminiNativeProvider } from "../../src/providers/geminiNative";
import { OpenAICompatProvider } from "../../src/providers/openaiCompat";
import { LLMError, type ResolvedProviderConfig } from "../../src/types/provider";

function sseResponse(lines: string[], status = 200): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(lines.join("")));
      controller.close();
    }
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream" }
  });
}

describe("GeminiNativeProvider", () => {
  const baseConfig: ResolvedProviderConfig = {
    provider: "gemini",
    model: "gemini-2.5-flash-lite",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "test-gemini-key",
    requiresApiKey: true,
    adapter: "gemini-native"
  };

  it("sends strictly minimal CORS-safe headers and streams deltas", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(Object.keys(headers).sort()).toEqual(["Content-Type", "x-goog-api-key"]);
      expect(headers["x-goog-api-key"]).toBe("test-gemini-key");
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"world"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":2,"cachedContentTokenCount":8}}\n\n'
      ]);
    });

    const provider = new GeminiNativeProvider(baseConfig, fetchMock as typeof fetch);
    const deltas: string[] = [];
    const result = await provider.stream(
      { system: "Static sys", messages: [{ role: "user", content: "Hi" }] },
      (d) => deltas.push(d)
    );

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(result.text).toBe("Hello world");
    expect(result.usage?.cachedInputTokens).toBe(8);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/models/gemini-2.5-flash-lite:streamGenerateContent?alt=sse"
    );
  });

  it("throws missing_key when apiKey is blank", async () => {
    const provider = new GeminiNativeProvider({ ...baseConfig, apiKey: "" }, vi.fn() as typeof fetch);
    await expect(
      provider.complete({ messages: [{ role: "user", content: "Hi" }] })
    ).rejects.toMatchObject({ code: "missing_key" });
  });

  it("maps 403 responses to auth LLMError", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "API key invalid" } }), { status: 403 })
    );
    const provider = new GeminiNativeProvider(baseConfig, fetchMock as typeof fetch);
    await expect(
      provider.complete({ messages: [{ role: "user", content: "Hi" }] })
    ).rejects.toBeInstanceOf(LLMError);
  });
});

describe("OpenAICompatProvider", () => {
  it("omits Authorization header for keyless local endpoints and streams tool calls + text", async () => {
    const config: ResolvedProviderConfig = {
      provider: "openai-compatible",
      model: "llama3.2",
      baseUrl: "http://localhost:11434/v1",
      apiKey: "",
      requiresApiKey: false,
      adapter: "openai-compat"
    };

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("http://localhost:11434/v1/chat/completions");
      const headers = init?.headers as Record<string, string>;
      expect(Object.keys(headers)).toEqual(["Content-Type"]);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Local "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    });

    const provider = new OpenAICompatProvider(config, fetchMock as typeof fetch);
    const deltas: string[] = [];
    const res = await provider.stream(
      { system: "Sys", messages: [{ role: "user", content: "Ping" }] },
      (d) => deltas.push(d)
    );
    expect(deltas).toEqual(["Local ", "OK"]);
    expect(res.text).toBe("Local OK");
  });

  it("sends only Content-Type and Authorization for cloud endpoints (no x-stainless headers)", async () => {
    const config: ResolvedProviderConfig = {
      provider: "openrouter",
      model: "google/gemini-2.5-flash-lite",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "or-key-123",
      requiresApiKey: true,
      adapter: "openai-compat"
    };

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(Object.keys(headers).sort()).toEqual(["Authorization", "Content-Type"]);
      expect(headers["Authorization"]).toBe("Bearer or-key-123");
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "Pong" }, finish_reason: "stop" }] }),
        { status: 200 }
      );
    });

    const provider = new OpenAICompatProvider(config, fetchMock as typeof fetch);
    const res = await provider.complete({ messages: [{ role: "user", content: "Ping" }] });
    expect(res.text).toBe("Pong");
  });

  it("never invokes fetch with provider instance as `this` (avoids browser Illegal invocation)", async () => {
    function strictBrowserFetch(this: unknown): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "OK" }] } }],
            choices: [{ message: { content: "OK" } }]
          }),
          { status: 200 }
        )
      );
    }

    const gemini = new GeminiNativeProvider(
      {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      strictBrowserFetch as typeof fetch
    );
    const openai = new OpenAICompatProvider(
      {
        provider: "openai",
        model: "gpt-4o-mini",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "openai-compat"
      },
      strictBrowserFetch as typeof fetch
    );

    expect((await gemini.complete({ messages: [{ role: "user", content: "hi" }] })).text).toBe("OK");
    expect((await openai.complete({ messages: [{ role: "user", content: "hi" }] })).text).toBe("OK");
  });
});
