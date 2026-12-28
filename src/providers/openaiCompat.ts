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

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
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
    ? " This HTTPS page cannot fetch an http:// endpoint (Mixed Content). Front local Ollama with Caddy or Tailscale Serve over HTTPS and set OLLAMA_ORIGINS."
    : " Check endpoint URL, server availability, and CORS (for Ollama, set OLLAMA_ORIGINS).";
  return new LLMError("cors_or_network", `Could not reach ${url}.${hint}`, {
    retryable: true,
    cause: err
  });
}

async function mapHttpError(resp: Response, providerLabel: string): Promise<LLMError> {
  let detail = `HTTP ${resp.status}`;
  try {
    const body = (await resp.json()) as OpenAIChatResponse;
    if (body?.error?.message) detail = body.error.message;
  } catch {
    try {
      const text = (await resp.text()).trim();
      if (text) detail = text.slice(0, 300);
    } catch {
      // keep default
    }
  }
  if (resp.status === 401 || resp.status === 403) {
    return new LLMError("auth", `${providerLabel} authentication failed (${resp.status}): ${detail}`, {
      status: resp.status
    });
  }
  if (resp.status === 429) {
    return new LLMError("rate_limit", `${providerLabel} rate limit exceeded: ${detail}`, {
      status: resp.status,
      retryable: true
    });
  }
  if (resp.status === 400) {
    return new LLMError("invalid_request", `${providerLabel} rejected the request: ${detail}`, {
      status: resp.status
    });
  }
  return new LLMError("provider_error", `${providerLabel} error (${resp.status}): ${detail}`, {
    status: resp.status,
    retryable: resp.status >= 500
  });
}

function toOpenAIMessages(req: CompletionRequest): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (req.system) {
    out.push({ role: "system", content: req.system });
  }
  for (const msg of req.messages) {
    if (msg.role === "system") {
      out.push({ role: "system", content: msg.content });
      continue;
    }
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId || "tool_call",
        content: msg.content
      });
      continue;
    }
    const entry: Record<string, unknown> = {
      role: msg.role,
      content: msg.content
    };
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      entry.tool_calls = msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.argumentsJson }
      }));
    }
    out.push(entry);
  }
  return out;
}

function buildOpenAIBody(
  model: string,
  req: CompletionRequest,
  stream: boolean
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: toOpenAIMessages(req),
    stream
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxOutputTokens !== undefined) body.max_tokens = req.maxOutputTokens;
  if (req.responseFormatJson) body.response_format = { type: "json_object" };
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }
    }));
  }
  return body;
}

function extractUsage(payload: OpenAIChatResponse): UsageInfo | undefined {
  const u = payload.usage;
  if (!u) return undefined;
  return {
    inputTokens: u.prompt_tokens,
    outputTokens: u.completion_tokens,
    cachedInputTokens: u.prompt_tokens_details?.cached_tokens
  };
}

export class OpenAICompatProvider implements LLMProvider {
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
        `No API key configured for ${this.config.provider}. Open Control Panel -> Settings -> Familiar to add your key.`
      );
    }
  }

  private headers(): Record<string, string> {
    // Strictly minimal headers: avoids Gemini /v1beta/openai/ 403 and unnecessary CORS preflight keys.
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey.trim()) {
      h["Authorization"] = `Bearer ${this.config.apiKey.trim()}`;
    }
    return h;
  }

  private endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    return `${base}/chat/completions`;
  }

  async complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult> {
    this.assertKey();
    const url = this.endpoint();
    let resp: Response;
    try {
      const doFetch = this.fetchFn;
      resp = await doFetch(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(buildOpenAIBody(this.config.model, req, false)),
        signal
      });
    } catch (err) {
      throw mapNetworkError(err, url);
    }
    if (!resp.ok) throw await mapHttpError(resp, this.config.provider);
    const payload = (await resp.json()) as OpenAIChatResponse;
    const choice = payload.choices?.[0];
    const toolCalls: ToolCall[] = [];
    for (const tc of choice?.message?.tool_calls ?? []) {
      if (tc.function?.name) {
        toolCalls.push({
          id: tc.id || `call_${toolCalls.length + 1}`,
          name: tc.function.name,
          argumentsJson: tc.function.arguments || "{}"
        });
      }
    }
    return {
      text: choice?.message?.content ?? "",
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: extractUsage(payload),
      finishReason: choice?.finish_reason ?? undefined
    };
  }

  async stream(
    req: CompletionRequest,
    onDelta: (text: string) => void,
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    this.assertKey();
    const url = this.endpoint();
    let resp: Response;
    try {
      const doFetch = this.fetchFn;
      resp = await doFetch(url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(buildOpenAIBody(this.config.model, req, true)),
        signal
      });
    } catch (err) {
      throw mapNetworkError(err, url);
    }
    if (!resp.ok) throw await mapHttpError(resp, this.config.provider);
    if (!resp.body) {
      const result = await this.complete(req, signal);
      if (result.text) onDelta(result.text);
      return result;
    }

    let text = "";
    const toolCallMap = new Map<number, { id: string; name: string; argumentsJson: string }>();
    let usage: UsageInfo | undefined;
    let finishReason: string | undefined;

    try {
      await readSseStream(
        resp.body,
        (event) => {
          if (!event.data || event.data === "[DONE]") return;
          let payload: OpenAIChatResponse;
          try {
            payload = JSON.parse(event.data) as OpenAIChatResponse;
          } catch {
            return;
          }
          const u = extractUsage(payload);
          if (u) usage = u;
          const choice = payload.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta = choice?.delta;
          if (delta?.content) {
            text += delta.content;
            onDelta(delta.content);
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallMap.get(idx) ?? {
                id: tc.id || `call_${idx + 1}`,
                name: "",
                argumentsJson: ""
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.argumentsJson += tc.function.arguments;
              toolCallMap.set(idx, existing);
            }
          }
        },
        signal
      );
    } catch (err) {
      throw mapNetworkError(err, url);
    }

    const toolCalls = Array.from(toolCallMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((tc) => tc.name.length > 0);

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
        message: `Connected to ${this.config.provider} (${this.config.model})`,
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
