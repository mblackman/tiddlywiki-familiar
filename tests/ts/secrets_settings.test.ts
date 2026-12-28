import { describe, expect, it } from "vitest";
import {
  SecretStore,
  deleteLegacyKeyTiddlers,
  findLegacyKeyTiddlers,
  type StorageLike
} from "../../src/config/secrets";
import { loadSettings, resolveProviderConfig } from "../../src/config/settings";
import { createMockTw } from "./helpers/mockWiki";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    getItem(k: string) {
      return data.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      data.set(k, v);
    },
    removeItem(k: string) {
      data.delete(k);
    }
  };
}

describe("SecretStore & Settings", () => {
  it("scopes API keys by origin+pathname, never writes to wiki, and purges legacy syncState", () => {
    const storage = createMemoryStorage({
      "familiar:syncState:localhost:8080/": '{"a":1}',
      "unrelated:key": "keep"
    });
    const storeA = new SecretStore({ scope: "https://wiki.example/personal", storage });
    const storeB = new SecretStore({ scope: "https://wiki.example/work", storage });

    storeA.setApiKey("gemini", "sk-personal-9999");
    expect(storeA.getApiKey("gemini")).toBe("sk-personal-9999");
    expect(storeA.getKeyStatus("gemini")).toEqual({
      present: true,
      mode: "localStorage",
      masked: "...9999"
    });
    expect(storeB.getApiKey("gemini")).toBe("");

    const purged = storeA.purgeLegacySyncState();
    expect(purged).toBe(1);
    expect(storage.getItem("familiar:syncState:localhost:8080/")).toBeNull();
    expect(storage.getItem("unrelated:key")).toBe("keep");
  });

  it("falls back to session-only memory when localStorage throws", () => {
    const brokenStorage: StorageLike = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); }
    };
    const store = new SecretStore({ scope: "file:///wiki.html", storage: brokenStorage });
    const status = store.setApiKey("openai", "sk-session-1234");
    expect(status).toEqual({ present: true, mode: "session-only", masked: "...1234" });
    expect(store.getApiKey("openai")).toBe("sk-session-1234");
  });

  it("detects and deletes legacy $:/config/.../APIKey tiddlers", () => {
    const { tw } = createMockTw([
      { title: "$:/config/mblackman/familiar/APIKey", text: "old-gateway-key" },
      { title: "$:/config/mblackman/ai-gateway/APIKey", text: "older-key" }
    ]);
    expect(findLegacyKeyTiddlers(tw.wiki)).toEqual([
      "$:/config/mblackman/familiar/APIKey",
      "$:/config/mblackman/ai-gateway/APIKey"
    ]);
    deleteLegacyKeyTiddlers(tw.wiki);
    expect(findLegacyKeyTiddlers(tw.wiki)).toEqual([]);
  });

  it("keeps per-provider wiki config and applies browser-local device override cleanly", () => {
    const storage = createMemoryStorage();
    const secrets = new SecretStore({ scope: "https://wiki.example/", storage });
    secrets.setApiKey("gemini", "gem-key");

    const { tw } = createMockTw([
      { title: "$:/config/mblackman/familiar/Provider", text: "gemini" },
      { title: "$:/config/mblackman/familiar/Model-gemini", text: "gemini-2.5-flash" },
      { title: "$:/config/mblackman/familiar/Model-openai", text: "gpt-4.1-mini" },
      { title: "$:/config/mblackman/familiar/AutoDigest", text: "no" }
    ]);

    const base = loadSettings(tw.wiki, secrets);
    expect(base.provider).toBe("gemini");
    expect(base.model).toBe("gemini-2.5-flash");
    expect(base.autoDigest).toBe(false);
    expect(base.usingDeviceOverride).toBe(false);

    secrets.setDeviceOverride({
      enabled: true,
      provider: "openai-compatible",
      model: "qwen3:8b",
      baseUrl: "https://ollama.lab.cc/v1/"
    });

    const overridden = resolveProviderConfig(tw.wiki, secrets);
    expect(overridden.provider).toBe("openai-compatible");
    expect(overridden.model).toBe("qwen3:8b");
    expect(overridden.baseUrl).toBe("https://ollama.lab.cc/v1");
    expect(overridden.requiresApiKey).toBe(false);
  });
});
