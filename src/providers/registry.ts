import type {
  LLMProvider,
  ProviderId,
  ProviderPreset,
  ResolvedProviderConfig
} from "../types/provider";
import { GeminiNativeProvider, type FetchLike } from "./geminiNative";
import { OpenAICompatProvider } from "./openaiCompat";

export const PROVIDER_PRESETS: Record<ProviderId, ProviderPreset> = {
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    defaultModel: "gemini-2.5-flash-lite",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    requiresApiKey: true,
    adapter: "gemini-native"
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresApiKey: true,
    adapter: "openai-compat"
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    defaultModel: "google/gemini-2.5-flash-lite",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    requiresApiKey: true,
    adapter: "openai-compat"
  },
  "openai-compatible": {
    id: "openai-compatible",
    label: "OpenAI-Compatible (Local / Custom)",
    defaultModel: "llama3.2",
    defaultBaseUrl: "http://localhost:11434/v1",
    requiresApiKey: false,
    adapter: "openai-compat",
    corsHint:
      "For local Ollama, set OLLAMA_ORIGINS to include your wiki origin (and use HTTPS via Caddy or Tailscale Serve if your wiki runs over HTTPS)."
  }
};

export function isProviderId(value: string): value is ProviderId {
  return value in PROVIDER_PRESETS;
}

export function getProviderPreset(id: ProviderId): ProviderPreset {
  return PROVIDER_PRESETS[id];
}

export function createProvider(
  config: ResolvedProviderConfig,
  fetchFn: FetchLike = fetch
): LLMProvider {
  if (config.adapter === "gemini-native") {
    return new GeminiNativeProvider(config, fetchFn);
  }
  return new OpenAICompatProvider(config, fetchFn);
}
