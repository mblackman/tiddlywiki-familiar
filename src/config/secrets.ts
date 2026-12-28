import type { ProviderId } from "../types/provider";
import type { TwWiki } from "../types/tw";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export interface DeviceOverride {
  enabled: boolean;
  provider?: ProviderId;
  model?: string;
  baseUrl?: string;
}

export type KeyStorageMode = "localStorage" | "session-only";

export interface KeyStatus {
  present: boolean;
  mode: KeyStorageMode;
  masked: string;
}

export const LEGACY_KEY_TIDDLERS = [
  "$:/config/mblackman/familiar/APIKey",
  "$:/config/mblackman/ai-gateway/APIKey"
] as const;

export function defaultWikiScope(): string {
  if (typeof location === "undefined") return "default";
  const origin = location.origin && location.origin !== "null" ? location.origin : "file";
  const pathname = location.pathname || "/";
  return `${origin}${pathname}`;
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 4) return "****";
  return `...${trimmed.slice(-4)}`;
}

export class SecretStore {
  private readonly scope: string;
  private readonly storage: StorageLike | null;
  private readonly memoryKeys = new Map<string, string>();
  private memoryOverride: DeviceOverride | null = null;
  private storageWritable: boolean;

  constructor(opts?: { scope?: string; storage?: StorageLike | null }) {
    this.scope = opts?.scope ?? defaultWikiScope();
    if (opts && "storage" in opts) {
      this.storage = opts.storage ?? null;
    } else {
      this.storage = typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
    }
    this.storageWritable = this.probeStorage();
  }

  private probeStorage(): boolean {
    if (!this.storage) return false;
    const probeKey = `familiar:v1:probe:${this.scope}`;
    try {
      this.storage.setItem(probeKey, "1");
      this.storage.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  }

  private keyStorageName(provider: ProviderId): string {
    return `familiar:v1:key:${this.scope}:${provider}`;
  }

  private overrideStorageName(): string {
    return `familiar:v1:override:${this.scope}`;
  }

  getApiKey(provider: ProviderId): string {
    const k = this.keyStorageName(provider);
    if (this.storageWritable && this.storage) {
      try {
        const val = this.storage.getItem(k);
        if (val !== null) return val;
      } catch {
        this.storageWritable = false;
      }
    }
    return this.memoryKeys.get(k) ?? "";
  }

  setApiKey(provider: ProviderId, rawKey: string): KeyStatus {
    const cleaned = rawKey.trim();
    const k = this.keyStorageName(provider);
    if (!cleaned) {
      this.clearApiKey(provider);
      return this.getKeyStatus(provider);
    }
    if (this.storageWritable && this.storage) {
      try {
        this.storage.setItem(k, cleaned);
        this.memoryKeys.delete(k);
        return this.getKeyStatus(provider);
      } catch {
        this.storageWritable = false;
      }
    }
    this.memoryKeys.set(k, cleaned);
    return this.getKeyStatus(provider);
  }

  clearApiKey(provider: ProviderId): void {
    const k = this.keyStorageName(provider);
    this.memoryKeys.delete(k);
    if (this.storage) {
      try {
        this.storage.removeItem(k);
      } catch {
        // Ignore storage errors during removal.
      }
    }
  }

  getKeyStatus(provider: ProviderId): KeyStatus {
    const key = this.getApiKey(provider);
    return {
      present: key.length > 0,
      mode: this.storageWritable ? "localStorage" : "session-only",
      masked: maskSecret(key)
    };
  }

  getDeviceOverride(): DeviceOverride {
    const k = this.overrideStorageName();
    if (this.storageWritable && this.storage) {
      try {
        const raw = this.storage.getItem(k);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<DeviceOverride>;
          return {
            enabled: Boolean(parsed.enabled),
            provider: parsed.provider,
            model: parsed.model || undefined,
            baseUrl: parsed.baseUrl || undefined
          };
        }
      } catch {
        // Fall through to memory / disabled default.
      }
    }
    return this.memoryOverride ? { ...this.memoryOverride } : { enabled: false };
  }

  setDeviceOverride(override: DeviceOverride): DeviceOverride {
    const normalized: DeviceOverride = {
      enabled: Boolean(override.enabled),
      provider: override.provider,
      model: override.model?.trim() || undefined,
      baseUrl: override.baseUrl?.trim() || undefined
    };
    const k = this.overrideStorageName();
    if (this.storageWritable && this.storage) {
      try {
        if (!normalized.enabled) {
          this.storage.removeItem(k);
        } else {
          this.storage.setItem(k, JSON.stringify(normalized));
        }
        this.memoryOverride = null;
        return normalized;
      } catch {
        this.storageWritable = false;
      }
    }
    this.memoryOverride = normalized.enabled ? normalized : null;
    return normalized;
  }

  clearDeviceOverride(): void {
    this.setDeviceOverride({ enabled: false });
  }

  purgeLegacySyncState(): number {
    if (!this.storage || typeof this.storage.length !== "number" || typeof this.storage.key !== "function") {
      return 0;
    }
    const toRemove: string[] = [];
    try {
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i);
        if (key && key.startsWith("familiar:syncState:")) {
          toRemove.push(key);
        }
      }
      for (const key of toRemove) {
        this.storage.removeItem(key);
      }
    } catch {
      return 0;
    }
    return toRemove.length;
  }
}

export function findLegacyKeyTiddlers(wiki: TwWiki): string[] {
  const found: string[] = [];
  for (const title of LEGACY_KEY_TIDDLERS) {
    const text = (wiki.getTiddlerText(title) || "").trim();
    if (text.length > 0) found.push(title);
  }
  return found;
}

export function deleteLegacyKeyTiddlers(wiki: TwWiki): string[] {
  const found = findLegacyKeyTiddlers(wiki);
  for (const title of found) {
    wiki.deleteTiddler(title);
  }
  return found;
}
