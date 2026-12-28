import { describe, expect, it, vi } from "vitest";
import { WikiCapabilities } from "../../src/capabilities/wikiCapabilities";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import type { CompletionResult, LLMProvider } from "../../src/types/provider";
import { createMockTw } from "./helpers/mockWiki";

function stubProvider(responses: CompletionResult[]): LLMProvider {
  let i = 0;
  return {
    config: {
      provider: "gemini",
      model: "gemini-2.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "k",
      requiresApiKey: true,
      adapter: "gemini-native"
    },
    complete: vi.fn(async () => responses[Math.min(i++, responses.length - 1)]!),
    stream: vi.fn(),
    testConnection: vi.fn()
  };
}

describe("WikiCapabilities (Phase 4)", () => {
  it("translates NL to a live-validated TW5 filter and retries if first attempt is empty", async () => {
    const { tw } = createMockTw([
      { title: "Sourdough", tags: ["Baking"], text: "Bread" },
      { title: "Ciabatta", tags: ["Baking"], text: "Bread" }
    ]);
    const provider = stubProvider([{ text: "[tag[Nonexistent]]" }, { text: "[tag[Baking]]" }]);
    const cap = new WikiCapabilities({
      tw,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const res = await cap.nlToFilter("all baking notes");
    expect(provider.complete).toHaveBeenCalledTimes(2);
    expect(res.filter).toBe("[tag[Baking]]");
    expect(res.matchCount).toBe(2);
  });

  it("synthesizes a filter scope into a new cited TW5 note opened in the story", async () => {
    const { tw, story } = createMockTw([
      { title: "Week 1", tags: ["Journal"], text: "Shipped Phase 1." },
      { title: "Week 2", tags: ["Journal"], text: "Shipped Phase 2." }
    ]);
    const provider = stubProvider([{ text: "! Rollup\n* Finished phases ([[Week 1]], [[Week 2]])." }]);
    const cap = new WikiCapabilities({
      tw,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const res = await cap.synthesizeFilter("[tag[Journal]]", "December Rollup");
    expect(res.title).toBe("Synthesis: December Rollup");
    expect(res.sources).toEqual(["Week 1", "Week 2"]);
    expect(story).toContain("Synthesis: December Rollup");
  });

  it("drafts a convention-aware structured tiddler from rough notes", async () => {
    const { tw, story } = createMockTw([
      { title: "Existing Recipe", tags: ["Baking"], text: "! Ingredients\n* Flour" }
    ]);
    const provider = stubProvider([
      {
        text: JSON.stringify({
          title: "Focaccia Notes",
          tags: ["Baking"],
          fields: { hydration: "80%" },
          text: "! Method\n* Cold ferment overnight"
        })
      }
    ]);
    const cap = new WikiCapabilities({
      tw,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const res = await cap.draftFromRoughNote("focaccia 80% hydration cold ferment");
    expect(res.title).toBe("Focaccia Notes");
    expect(tw.wiki.getTiddler("Focaccia Notes")?.fields.hydration).toBe("80%");
    expect(story).toContain("Focaccia Notes");
  });

  it("finds unlinked mentions, ignores already-linked titles, and applies [[wikilink]] cleanly", () => {
    const { tw } = createMockTw([
      { title: "Bread", text: "I fed the Starter Schedule and checked [[Homelab]] today." },
      { title: "Starter Schedule", text: "1:2:2 ratio" },
      { title: "Homelab", text: "Caddy proxy" }
    ]);
    const cap = new WikiCapabilities({
      tw,
      getProvider: () => stubProvider([]),
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const mentions = cap.findUnlinkedMentions("Bread");
    expect(mentions.map((m) => m.target)).toEqual(["Starter Schedule"]);

    expect(cap.applyAutoLink("Bread", "Starter Schedule")).toBe(true);
    expect(tw.wiki.getTiddlerText("Bread")).toContain("[[Starter Schedule]]");
    expect(cap.findUnlinkedMentions("Bread")).toEqual([]);
  });

  it("audits graph for orphans and fragmented/plural tags with zero LLM calls", () => {
    const { tw } = createMockTw([
      { title: "Connected A", tags: ["Recipe"], text: "Links to [[Connected B]]." },
      { title: "Connected B", tags: ["Recipes"], text: "Backlinked." },
      { title: "Lonely Note", tags: ["Misc"], text: "No links anywhere." }
    ]);
    const cap = new WikiCapabilities({
      tw,
      getProvider: () => stubProvider([]),
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const report = cap.auditGraph();
    expect(report.orphans).toEqual(["Lonely Note"]);
    expect(report.fragmentedTags).toEqual([{ canonical: "recipe", variants: ["Recipe", "Recipes"] }]);
  });
});
