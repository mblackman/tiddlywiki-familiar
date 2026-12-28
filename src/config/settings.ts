import type { ProviderId, ResolvedProviderConfig } from "../types/provider";
import type { TwWiki } from "../types/tw";
import { getProviderPreset, isProviderId } from "../providers/registry";
import { defaultEmbeddingModelFor, type EmbeddingConfig } from "../embeddings/embedClient";
import type { SecretStore } from "./secrets";

export const CONFIG_PREFIX = "$:/config/mblackman/familiar/";

export interface FamiliarSettings {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  usingDeviceOverride: boolean;
  chatNoteTemplate: string;
  autoDigest: boolean;
  ragTopK: number;
  contextBudgetChars: number;
  searchResultCount: number;
  relatedCount: number;
  embeddingsEnabled: boolean;
  embeddingModel: string;
  embeddingDimensions: number;
}

export function readConfigString(wiki: TwWiki, name: string): string {
  return (wiki.getTiddlerText(CONFIG_PREFIX + name) || "").trim();
}

export function readConfigInt(wiki: TwWiki, name: string, fallback: number, min = 1, max = 200000): number {
  const raw = readConfigString(wiki, name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(n, max);
}

export function readConfigBool(wiki: TwWiki, name: string, fallback: boolean): boolean {
  const raw = readConfigString(wiki, name).toLowerCase();
  if (!raw) return fallback;
  if (raw === "yes" || raw === "true" || raw === "on" || raw === "1") return true;
  if (raw === "no" || raw === "false" || raw === "off" || raw === "0") return false;
  return fallback;
}

export function loadSettings(wiki: TwWiki, secrets: SecretStore): FamiliarSettings {
  const rawWikiProvider = readConfigString(wiki, "Provider");
  const wikiProvider: ProviderId = isProviderId(rawWikiProvider) ? rawWikiProvider : "gemini";

  const override = secrets.getDeviceOverride();
  const usingDeviceOverride = Boolean(override.enabled);
  const provider: ProviderId =
    usingDeviceOverride && override.provider && isProviderId(override.provider)
      ? override.provider
      : wikiProvider;

  const preset = getProviderPreset(provider);
  const wikiModel = readConfigString(wiki, `Model-${provider}`);
  const wikiBaseUrl = readConfigString(wiki, `BaseURL-${provider}`);

  const model =
    (usingDeviceOverride && override.model ? override.model : wikiModel) || preset.defaultModel;
  const baseUrl = (
    (usingDeviceOverride && override.baseUrl ? override.baseUrl : wikiBaseUrl) || preset.defaultBaseUrl
  ).replace(/\/+$/, "");

  return {
    provider,
    model,
    baseUrl,
    usingDeviceOverride,
    chatNoteTemplate: readConfigString(wiki, "ChatNoteTemplate") || "AI Chat: {name}",
    autoDigest: readConfigBool(wiki, "AutoDigest", true),
    ragTopK: readConfigInt(wiki, "RagTopK", 8, 1, 40),
    contextBudgetChars: readConfigInt(wiki, "ContextBudgetChars", 24000, 2000, 200000),
    searchResultCount: readConfigInt(wiki, "SearchResultCount", 10, 1, 50),
    relatedCount: readConfigInt(wiki, "RelatedCount", 5, 1, 25),
    embeddingsEnabled: readConfigBool(wiki, "EmbeddingsEnabled", false),
    embeddingModel: readConfigString(wiki, "EmbeddingModel") || defaultEmbeddingModelFor(provider),
    embeddingDimensions: readConfigInt(wiki, "EmbeddingDimensions", 512, 64, 3072)
  };
}

export function resolveEmbeddingConfig(wiki: TwWiki, secrets: SecretStore): EmbeddingConfig {
  const providerCfg = resolveProviderConfig(wiki, secrets);
  const settings = loadSettings(wiki, secrets);
  return {
    provider: providerCfg.provider,
    adapter: providerCfg.adapter,
    baseUrl: providerCfg.baseUrl,
    apiKey: providerCfg.apiKey,
    requiresApiKey: providerCfg.requiresApiKey,
    model: settings.embeddingModel,
    dimensions: settings.embeddingDimensions
  };
}

export function resolveProviderConfig(
  wiki: TwWiki,
  secrets: SecretStore
): ResolvedProviderConfig {
  const settings = loadSettings(wiki, secrets);
  const preset = getProviderPreset(settings.provider);
  const apiKey = secrets.getApiKey(settings.provider);
  return {
    provider: settings.provider,
    model: settings.model,
    baseUrl: settings.baseUrl,
    apiKey,
    requiresApiKey: preset.requiresApiKey,
    adapter: preset.adapter
  };
}
