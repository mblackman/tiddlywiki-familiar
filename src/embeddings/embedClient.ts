import { LLMError, type ResolvedProviderConfig } from "../types/provider";

export type EmbedTaskType = "document" | "query";

export interface EmbeddingConfig {
  provider: ResolvedProviderConfig["provider"];
  adapter: ResolvedProviderConfig["adapter"];
  baseUrl: string;
  apiKey: string;
  requiresApiKey: boolean;
  model: string;
  dimensions: number;
}

export function defaultEmbeddingModelFor(provider: ResolvedProviderConfig["provider"]): string {
  switch (provider) {
    case "gemini":
      return "gemini-embedding-001";
    case "openai":
      return "text-embedding-3-small";
    case "openrouter":
      return "openai/text-embedding-3-small";
    case "openai-compatible":
      return "nomic-embed-text";
  }
}

export function applyEmbeddingPrefix(model: string, text: string, task: EmbedTaskType): string {
  if (model.toLowerCase().includes("nomic")) {
    const prefix = task === "query" ? "search_query: " : "search_document: ";
    return text.startsWith(prefix) ? text : prefix + text;
  }
  return text;
}

const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export class DirectEmbedClient {
  private readonly cfg: EmbeddingConfig;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: EmbeddingConfig, fetchFn: typeof fetch = defaultFetch) {
    this.cfg = cfg;
    this.fetchFn = fetchFn;
  }

  private assertKey(): void {
    if (this.cfg.requiresApiKey && !this.cfg.apiKey.trim()) {
      throw new LLMError("missing_key", `No API key configured for ${this.cfg.provider} embeddings.`);
    }
  }

  async embedBatch(
    texts: string[],
    task: EmbedTaskType,
    signal?: AbortSignal
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    this.assertKey();
    const prepared = texts.map((t) => applyEmbeddingPrefix(this.cfg.model, t.slice(0, 6000), task));

    if (this.cfg.adapter === "gemini-native") {
      return this.embedGeminiBatch(prepared, task, signal);
    }
    return this.embedOpenAIBatch(prepared, signal);
  }

  private async embedGeminiBatch(
    texts: string[],
    task: EmbedTaskType,
    signal?: AbortSignal
  ): Promise<Float32Array[]> {
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const model = encodeURIComponent(this.cfg.model);
    const url = `${base}/models/${model}:batchEmbedContents`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey.trim()) headers["x-goog-api-key"] = this.cfg.apiKey.trim();

    const geminiTask = task === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
    const body = {
      requests: texts.map((text) => ({
        model: `models/${this.cfg.model}`,
        content: { parts: [{ text }] },
        taskType: geminiTask,
        outputDimensionality: this.cfg.dimensions
      }))
    };

    const doFetch = this.fetchFn;
    const resp = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal
    });
    if (!resp.ok) {
      throw new LLMError("provider_error", `Gemini embeddings failed (${resp.status})`, {
        status: resp.status
      });
    }
    const payload = (await resp.json()) as { embeddings?: Array<{ values?: number[] }> };
    const list = payload.embeddings ?? [];
    if (list.length !== texts.length) {
      throw new LLMError("provider_error", `Expected ${texts.length} embeddings, got ${list.length}`);
    }
    return list.map((item) => new Float32Array(item.values ?? []));
  }

  private async embedOpenAIBatch(
    texts: string[],
    signal?: AbortSignal
  ): Promise<Float32Array[]> {
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const url = `${base}/embeddings`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey.trim()) headers["Authorization"] = `Bearer ${this.cfg.apiKey.trim()}`;

    const body: Record<string, unknown> = {
      model: this.cfg.model,
      input: texts
    };
    if (this.cfg.model.includes("text-embedding-3") && this.cfg.dimensions > 0) {
      body.dimensions = this.cfg.dimensions;
    }

    const doFetch = this.fetchFn;
    const resp = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal
    });
    if (!resp.ok) {
      throw new LLMError("provider_error", `Embeddings request failed (${resp.status})`, {
        status: resp.status
      });
    }
    const payload = (await resp.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
    };
    const items = (payload.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (items.length !== texts.length) {
      throw new LLMError("provider_error", `Expected ${texts.length} embeddings, got ${items.length}`);
    }
    return items.map((item) => new Float32Array(item.embedding ?? []));
  }
}
