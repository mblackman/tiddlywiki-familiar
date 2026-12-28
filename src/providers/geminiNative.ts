import {
  LLMError,
  type ChatMessage,
  type CompletionRequest,
  type CompletionResult,
  type ConnectionTestResult,
  type LLMProvider,
  type ResolvedProviderConfig,
  type ToolCall,
  type UsageInfo
} from "../types/provider";
import { readSseStream } from "./sse";

export type FetchLike = typeof fetch;

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name?: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  error?: { message?: string; status?: string };
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"))
  );
}

function mapNetworkError(err: unknown, url: string): LLMError {
  if (err instanceof LLMError) return err;
  if (isAbortError(err)) {
    return new LLMError("aborted", "Request cancelled.", { cause: err });
  }
  const mixedContent =
    typeof location !== "undefined" &&
    location.protocol === "https:" &&
    url.startsWith("http://");
  const hint = mixedContent
    ? " This HTTPS page cannot fetch an http:// endpoint (Mixed Content). Use an HTTPS proxy (such as Caddy or Tailscale Serve)."
    : " Check your network connection, endpoint URL, and CORS settings.";
  return new LLMError("cors_or_network", `Could not reach ${url}.${hint}`, {
    retryable: true,
    cause: err
  });
}

async function mapHttpError(resp: Response): Promise<LLMError> {
  let detail = `HTTP ${resp.status}`;
  try {
    const body = (await resp.json()) as GeminiResponsePayload;
    if (body?.error?.message) detail = body.error.message;
  } catch {
    try {
      const text = (await resp.text()).trim();
      if (text) detail = text.slice(0, 300);
    } catch {
      // keep default status text
    }
  }
  if (resp.status === 401 || resp.status === 403) {
    return new LLMError("auth", `Gemini authentication failed (${resp.status}): ${detail}`, {
      status: resp.status
    });
  }
  if (resp.status === 429) {
    return new LLMError("rate_limit", `Gemini rate limit exceeded: ${detail}`, {
      status: resp.status,
      retryable: true
    });
  }
  if (resp.status === 400) {
    return new LLMError("invalid_request", `Gemini rejected the request: ${detail}`, {
      status: resp.status
    });
  }
  return new LLMError("provider_error", `Gemini error (${resp.status}): ${detail}`, {
    status: resp.status,
    retryable: resp.status >= 500
  });
}

function pushGeminiContent(contents: GeminiContent[], role: "user" | "model", parts: GeminiPart[]): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  // Gemini requires strict user/model alternation: coalesce adjacent same-role turns
  // (e.g., parallel tool responses or a retry after a failed/cancelled turn).
  if (last && last.role === role) {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role, parts });
}

function toGeminiContents(messages: ChatMessage[]): GeminiContent[] {
  const contents: GeminiContent[] = [];
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "tool") {
      pushGeminiContent(contents, "user", [
        {
          functionResponse: {
            name: msg.toolName || "tool",
            response: { result: msg.content }
          }
        }
      ]);
      continue;
    }
    const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const parts: GeminiPart[] = [];
    if (msg.content) parts.push({ text: msg.content });
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.argumentsJson || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        parts.push({ functionCall: { name: tc.name, args: parsedArgs } });
      }
    }
    pushGeminiContent(contents, role, parts);
  }
  return contents;
}

function buildGeminiBody(req: CompletionRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    contents: toGeminiContents(req.messages)
  };
  if (req.system) {
    body.system_instruction = { parts: [{ text: req.system }] };
  }
  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = req.maxOutputTokens;
  if (req.responseFormatJson) generationConfig.responseMimeType = "application/json";
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }
  if (req.tools && req.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }))
      }
    ];
  }
  return body;
}

function extractUsage(payload: GeminiResponsePayload): UsageInfo | undefined {
  const u = payload.usageMetadata;
  if (!u) return undefined;
  return {
    inputTokens: u.promptTokenCount,
    outputTokens: u.candidatesTokenCount,
    cachedInputTokens: u.cachedContentTokenCount
  };
}

export class GeminiNativeProvider implements LLMProvider {
  readonly config: ResolvedProviderConfig;
  private readonly fetchFn: FetchLike;

  constructor(config: ResolvedProviderConfig, fetchFn: FetchLike = defaultFetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  private assertKey(): void {
    if (this.config.requiresApiKey && !this.config.apiKey.trim()) {
      throw new LLMError(
        "missing_key",
        "No Gemini API key configured. Open Control Panel -> Settings -> Familiar to add your key."
      );
    }
  }

  private headers(): Record<string, string> {
    // Strictly minimal headers: Gemini rejects extra SDK/tracking headers via CORS 403.
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey.trim()) {
      h["x-goog-api-key"] = this.config.apiKey.trim();
    }
    return h;
  }

  private endpoint(method: "generateContent" | "streamGenerateContent"): string {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const model = encodeURIComponent(this.config.model);
    const suffix = method === "streamGenerateContent" ? ":streamGenerateContent?alt=sse" : ":generateContent";
    return `${base}/models/${model}${suffix}`;
  }

  async complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult> {
    this.assertKey();
    const url = this.endpoint("generateContent");
    let resp: Response;
    try {
      const doFetch = this.fetchFn;
      resp = await doFetch(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(buildGeminiBody(req)),
        signal
      });
    } catch (err) {
      throw mapNetworkError(err, url);
    }
    if (!resp.ok) throw await mapHttpError(resp);
    const payload = (await resp.json()) as GeminiResponsePayload;
    const candidate = payload.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    let text = "";
    const toolCalls: ToolCall[] = [];
    for (const part of parts) {
      if (part.text && !part.thought) text += part.text;
      if (part.functionCall?.name) {
        toolCalls.push({
          id: `gemini_call_${toolCalls.length + 1}`,
          name: part.functionCall.name,
          argumentsJson: JSON.stringify(part.functionCall.args ?? {})
        });
      }
    }
    return {
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: extractUsage(payload),
      finishReason: candidate?.finishReason
    };
  }

  async stream(
    req: CompletionRequest,
    onDelta: (text: string) => void,
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    this.assertKey();
    const url = this.endpoint("streamGenerateContent");
    let resp: Response;
    try {
      const doFetch = this.fetchFn;
      resp = await doFetch(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(buildGeminiBody(req)),
        signal
      });
    } catch (err) {
      throw mapNetworkError(err, url);
    }
    if (!resp.ok) throw await mapHttpError(resp);
    if (!resp.body) {
      const result = await this.complete(req, signal);
      if (result.text) onDelta(result.text);
      return result;
    }

    let text = "";
    const toolCalls: ToolCall[] = [];
    let usage: UsageInfo | undefined;
    let finishReason: string | undefined;

    try {
      await readSseStream(
        resp.body,
        (event) => {
          if (!event.data || event.data === "[DONE]") return;
          let payload: GeminiResponsePayload;
          try {
            payload = JSON.parse(event.data) as GeminiResponsePayload;
          } catch {
            return;
          }
          const u = extractUsage(payload);
          if (u) usage = u;
          const candidate = payload.candidates?.[0];
          if (candidate?.finishReason) finishReason = candidate.finishReason;
          const parts = candidate?.content?.parts ?? [];
          for (const part of parts) {
            if (part.text && !part.thought) {
              text += part.text;
              onDelta(part.text);
            }
            if (part.functionCall?.name) {
              toolCalls.push({
                id: `gemini_call_${toolCalls.length + 1}`,
                name: part.functionCall.name,
                argumentsJson: JSON.stringify(part.functionCall.args ?? {})
              });
            }
          }
        },
        signal
      );
    } catch (err) {
      throw mapNetworkError(err, url);
    }

    return {
      text,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage,
      finishReason
    };
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectionTestResult> {
    const start = Date.now();
    try {
      await this.complete(
        {
          messages: [{ role: "user", content: "Reply with OK." }],
          maxOutputTokens: 8,
          temperature: 0
        },
        signal
      );
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Connected to Gemini (${this.config.model})`,
        model: this.config.model
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: msg,
        model: this.config.model
      };
    }
  }
}
