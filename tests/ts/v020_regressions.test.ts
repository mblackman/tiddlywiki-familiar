import { describe, expect, it, vi } from "vitest";
import { AgenticAskOrchestrator } from "../../src/ask/agenticOrchestrator";
import { WikiToolExecutor, detectFilterError } from "../../src/ask/wikiTools";
import { WikiCapabilities } from "../../src/capabilities/wikiCapabilities";
import { ChatTranscriptManager } from "../../src/chat/transcript";
import { NoteCommandRunner } from "../../src/commands/noteCommands";
import { Int8VectorStore } from "../../src/embeddings/vectorStore";
import { linkifyKnownTitles, sanitizeWikitextOutput } from "../../src/prompts/citations";
import { GeminiNativeProvider } from "../../src/providers/geminiNative";
import { HybridRetrievalEngine } from "../../src/retrieval/hybridEngine";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import type { LLMProvider } from "../../src/types/provider";
import { createMockTw } from "./helpers/mockWiki";

describe("v0.20 Sanitizer & Linkification Safety", () => {
  it("preserves TW5 # ordered lists while converting Markdown 1. lists and standalone ## headings", () => {
    const input = "## Steps\n# First step\n## Nested step\n# Second step\n\n1. Markdown item\n  2. Sub item";
    expect(sanitizeWikitextOutput(input)).toBe(
      "!! Steps\n# First step\n## Nested step\n# Second step\n\n# Markdown item\n## Sub item"
    );
  });

  it("does not corrupt inline code, URLs, widgets, or macros when linkifying known titles", () => {
    const raw =
      "Read `Backup Plan`, visit https://example.com/Backup%20Plan, run <<macro Backup Plan>>, <$view field='Backup Plan'/>, and check Backup Plan.";
    expect(linkifyKnownTitles(raw, ["Backup Plan"])).toBe(
      "Read `Backup Plan`, visit https://example.com/Backup%20Plan, run <<macro Backup Plan>>, <$view field='Backup Plan'/>, and check [[Backup Plan]]."
    );
  });
});

describe("v0.20 Filter Validation, Tool Security & Budget Clamps", () => {
  it("detects TW5 Filter error return arrays in detectFilterError and nlToFilter", async () => {
    expect(detectFilterError(["Filter error: Missing closing bracket"])).toBe(
      "Filter error: Missing closing bracket"
    );
    expect(detectFilterError(["Note A"])).toBeNull();

    const { tw } = createMockTw([{ title: "Note A", text: "Hello", tags: ["Work"] }]);
    const origFilter = tw.wiki.filterTiddlers.bind(tw.wiki);
    tw.wiki.filterTiddlers = (expr: string) => {
      if (expr.includes("Broken")) return ["Filter error: Missing closing bracket"];
      return origFilter(expr);
    };

    let calls = 0;
    const provider: LLMProvider = {
      config: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      complete: vi.fn(async () => {
        calls++;
        return { text: calls === 1 ? "[tag[Broken" : "[tag[Work]]" };
      }),
      stream: vi.fn(),
      testConnection: vi.fn()
    };

    const caps = new WikiCapabilities({
      tw,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true })
    });

    const res = await caps.nlToFilter("work notes");
    expect(calls).toBe(2);
    expect(res.filter).toBe("[tag[Work]]");
    expect(res.error).toBeUndefined();
    expect(res.matchCount).toBe(1);
  });

  it("blocks $:/ system tiddlers and enforces active sidebar filter in WikiToolExecutor", async () => {
    const { tw } = createMockTw([
      { title: "$:/temp/volatile/familiar/api-key-draft", text: "sk-secret-123" },
      { title: "Work Note", text: "Quarterly roadmap", tags: ["Work"] },
      { title: "Personal Note", text: "Grocery list", tags: ["Personal"] }
    ]);
    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const executor = new WikiToolExecutor(tw.wiki, engine);

    const sysRead = await executor.execute(
      "get_tiddler",
      JSON.stringify({ title: "$:/temp/volatile/familiar/api-key-draft" })
    );
    expect(sysRead.output).toContain("restricted");
    expect(sysRead.output).not.toContain("sk-secret-123");

    const outOfScope = await executor.execute(
      "get_tiddler",
      JSON.stringify({ title: "Personal Note" }),
      "[tag[Work]]"
    );
    expect(outOfScope.output).toContain("outside the active filter scope");
    expect(outOfScope.output).not.toContain("Grocery list");

    const inScope = await executor.execute(
      "get_tiddler",
      JSON.stringify({ title: "Work Note" }),
      "[tag[Work]]"
    );
    expect(inScope.output).toContain("Quarterly roadmap");
  });

  it("honors RagTopK > 6 and ContextBudgetChars > 14000 without clamping", async () => {
    const notes = Array.from({ length: 10 }, (_, i) => ({
      title: `Baking Note ${i + 1}`,
      text: `Sourdough baking guide ${i + 1} `.repeat(80),
      tags: ["Baking"]
    }));
    const { tw } = createMockTw(notes);
    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const spy = vi.spyOn(engine, "retrieveForAsk");

    const provider: LLMProvider = {
      config: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      complete: vi.fn(async () => ({ text: "Answered." })),
      stream: vi.fn(),
      testConnection: vi.fn()
    };

    const orch = new AgenticAskOrchestrator({
      wiki: tw.wiki,
      getProvider: () => provider,
      retrieval: engine,
      getBudget: () => ({ topK: 10, maxTotalChars: 24000, maxCharsPerNote: 4000 })
    });

    await orch.ask({ question: "sourdough baking" });
    expect(spy).toHaveBeenCalledWith(
      "sourdough baking",
      expect.objectContaining({ topK: 10, maxTotalChars: 24000, maxCharsPerNote: 4000 })
    );
  });
});

describe("v0.20 Gemini 2.5 Protocol Fixes", () => {
  it("groups parallel tool responses into one user turn, coalesces adjacent user turns, and skips part.thought", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetchFn: typeof fetch = vi.fn(async (_url, init) => {
      sentBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Internal chain of thought...", thought: true },
                  { text: "Clean final answer." }
                ]
              },
              finishReason: "STOP"
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const provider = new GeminiNativeProvider(
      {
        provider: "gemini",
        model: "gemini-2.5-flash",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-key",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      fetchFn
    );

    const res = await provider.complete({
      messages: [
        { role: "user", content: "First unanswered question" },
        { role: "user", content: "Second question" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "search_wiki", argumentsJson: '{"query":"a"}' },
            { id: "c2", name: "run_filter", argumentsJson: '{"filter":"[tag[Work]]"}' }
          ]
        },
        { role: "tool", toolCallId: "c1", toolName: "search_wiki", content: '{"results":[]}' },
        { role: "tool", toolCallId: "c2", toolName: "run_filter", content: '{"items":[]}' }
      ]
    });

    expect(res.text).toBe("Clean final answer.");
    const contents = sentBody?.contents as Array<{ role: string; parts: unknown[] }>;
    // Coalesced user turns (index 0), model tool calls (index 1), coalesced parallel tool responses (index 2).
    expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(contents[0]!.parts).toHaveLength(2);
    expect(contents[2]!.parts).toHaveLength(2);
  });
});

describe("v0.20 Saved Chats, Tasks Error Guard & Wiki Health", () => {
  it("keys new saved chats by stable chat-id so renames keep turns attached", () => {
    const { tw } = createMockTw();
    const transcript = new ChatTranscriptManager(tw);
    const noteTitle = transcript.createNewChatNote("My Chat", "AI Chat: {name}");
    transcript.appendTurn("user", "Hello", undefined, noteTitle);

    const tid = tw.wiki.getTiddler(noteTitle)!;
    expect(tid.fields["chat-id"]).toBeTruthy();
    const prefixBefore = transcript.turnPrefixFor(noteTitle);
    expect(prefixBefore).toContain(String(tid.fields["chat-id"]));

    // Simulate TW5 rename (add new tiddler with same fields + delete old)
    tw.wiki.addTiddler(new tw.Tiddler(tid.fields, { title: "Renamed Chat" }));
    tw.wiki.deleteTiddler(noteTitle);

    expect(transcript.turnPrefixFor("Renamed Chat")).toBe(prefixBefore);
    expect(transcript.historyFor(transcript.turnPrefixFor("Renamed Chat"))).toHaveLength(1);
  });

  it("stores extract-tasks errors in the error field so Insert into note is suppressed", async () => {
    const { tw } = createMockTw([{ title: "Note A", text: "Do something" }]);
    const provider: LLMProvider = {
      config: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      complete: vi.fn(async () => {
        throw new Error("Quota exceeded");
      }),
      stream: vi.fn(),
      testConnection: vi.fn()
    };

    const runner = new NoteCommandRunner({
      tw,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      getRelatedCount: () => 5
    });

    await runner.runExtractTasks("Note A");
    const state = tw.wiki.getTiddler("$:/temp/familiar/tasks/Note A");
    expect(state?.fields.error).toBe("Quota exceeded");
    expect(state?.fields.text).toBe("");
  });

  it("runs Wiki Health: skips protected spans in mentions, links orphans, merges fragmented tags, and cleans orphan chat turns", async () => {
    const { tw } = createMockTw([
      { title: "Sourdough Guide", text: "Use `Levain` and https://example.com/Levain.", tags: ["Recipes"] },
      { title: "Levain", text: "Starter flour and water.", tags: ["Recipe"] },
      { title: "Orphan Note", text: "Isolated sourdough flour notes.", tags: ["Baking"] },
      { title: "$:/familiar/chat/deleted-chat-id/turn/000001", text: "Old turn", tags: ["ai-chat-turn"] }
    ]);

    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const caps = new WikiCapabilities({
      tw,
      getProvider: () => ({}) as LLMProvider,
      retrieval: engine
    });

    // Protected spans (inline code + URL) must NOT trigger unlinked mentions.
    expect(caps.findUnlinkedMentions("Sourdough Guide")).toEqual([]);

    const health = await caps.auditGraphWithSuggestions(20);
    expect(health.orphans.some((o) => o.title === "Orphan Note")).toBe(true);
    expect(health.fragmentedTags.length).toBe(1);
    expect(health.orphanChatTurns).toEqual(["$:/familiar/chat/deleted-chat-id/turn/000001"]);

    // Link orphan to neighbor
    expect(caps.linkOrphanToNeighbor("Orphan Note", "Sourdough Guide")).toBe(true);
    expect(tw.wiki.getTiddlerText("Orphan Note")).toContain("Related: [[Sourdough Guide]]");

    // Merge fragmented tags
    const merged = caps.mergeTag("Recipe", ["Recipe", "Recipes"]);
    expect(merged).toBe(1);
    expect(tw.wiki.getTiddler("Sourdough Guide")?.fields.tags).toEqual(["Recipe"]);

    // Clean up orphan chat turns
    expect(caps.cleanupOrphanChatTurns()).toBe(1);
    expect(tw.wiki.tiddlerExists("$:/familiar/chat/deleted-chat-id/turn/000001")).toBe(false);
  });
});

describe("v0.20 Hybrid Vector Store Fixes", () => {
  it("prunes deleted notes on re-index and reuses cached vector in related() without extra fetch", async () => {
    const { tw } = createMockTw([
      { title: "Note A", text: "Sourdough bread hydration" },
      { title: "Note B", text: "Artisan bread fermentation" },
      { title: "Temp Note", text: "Temporary note to delete" }
    ]);

    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as { input?: string[] };
      const inputs = body.input ?? [];
      return new Response(
        JSON.stringify({
          data: inputs.map((text, index) => ({
            index,
            embedding: text.includes("bread") ? [1, 0, 0, 0] : [0, 1, 0, 0]
          }))
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const store = new Int8VectorStore("test-scope-v020");
    const hybrid = new HybridRetrievalEngine({
      wiki: tw.wiki,
      lexical: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      vectorStore: store,
      isEmbeddingsEnabled: () => true,
      getEmbeddingConfig: () => ({
        provider: "openai-compatible",
        adapter: "openai-compat",
        baseUrl: "http://localhost:11434/v1",
        apiKey: "",
        requiresApiKey: false,
        model: "nomic-embed-text",
        dimensions: 512
      }),
      fetchFn
    });

    await hybrid.indexWikiVectors();
    expect(store.size).toBe(3);
    expect(store.get("Note A")?.dim).toBe(4);

    // Delete Temp Note and re-index -> should prune from store with 0 new embed calls
    tw.wiki.deleteTiddler("Temp Note");
    const callsBefore = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await hybrid.indexWikiVectors();
    expect(store.size).toBe(2);
    expect(store.get("Temp Note")).toBeUndefined();
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);

    // related("Note A") should reuse cached Int8 vector with zero extra fetch calls
    const rel = await hybrid.related("Note A", 3);
    expect(rel.results.map((r) => r.title)).toContain("Note B");
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
  });
});

describe("v0.20 UI Template Filter Compilation", () => {
  it("compiles every TW5 filter in all plugin UI templates without syntax errors", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const { createRequire } = await import("module");
    const req = createRequire(import.meta.url);
    const { TiddlyWiki } = req("tiddlywiki") as {
      TiddlyWiki: () => {
        boot: { argv: string[]; boot: () => void };
        wiki: { filterTiddlers: (expr: string) => string[] };
      };
    };
    const tw = TiddlyWiki();
    tw.boot.argv = [];
    tw.boot.boot();

    const uiDir = path.join(process.cwd(), "plugins", "mblackman", "familiar", "ui");
    const files = fs.readdirSync(uiDir).filter((f) => f.endsWith(".tid"));
    const errors: Array<{ file: string; expr: string; error: string }> = [];

    for (const file of files) {
      const txt = fs.readFileSync(path.join(uiDir, file), "utf8");
      const matches = [
        ...txt.matchAll(/\{\{\{([\s\S]*?)\}\}\}/g),
        ...txt.matchAll(/\$?filter="([^"]+)"/g)
      ];
      for (const m of matches) {
        const expr = (m[1] ?? "").trim();
        if (!expr) continue;
        const res = tw.wiki.filterTiddlers(expr);
        if (res.length === 1 && typeof res[0] === "string" && res[0].startsWith("Filter error:")) {
          errors.push({ file, expr, error: res[0] });
        }
      }
    }

    expect(errors).toEqual([]);
  });
});
