import { describe, expect, it, vi } from "vitest";
import { AgenticAskOrchestrator } from "../../src/ask/agenticOrchestrator";
import { WikiToolExecutor } from "../../src/ask/wikiTools";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import type { CompletionResult, LLMProvider } from "../../src/types/provider";
import type { ToolTraceStep } from "../../src/types/retrieval";
import { createMockTw } from "./helpers/mockWiki";

function makeProvider(responses: CompletionResult[]): LLMProvider {
  let idx = 0;
  const next = () => {
    const res = responses[Math.min(idx, responses.length - 1)]!;
    idx++;
    return res;
  };
  return {
    config: {
      provider: "gemini",
      model: "gemini-2.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "k",
      requiresApiKey: true,
      adapter: "gemini-native"
    },
    complete: vi.fn(async () => next()),
    stream: vi.fn(async (_req, onDelta) => {
      const res = next();
      if (res.text) onDelta(res.text);
      return res;
    }),
    testConnection: vi.fn()
  };
}

describe("WikiToolExecutor & AgenticAskOrchestrator", () => {
  it("executes all 5 read-only tools accurately against $tw.wiki", async () => {
    const { tw } = createMockTw([
      { title: "Homelab", tags: ["Ops"], project: "lab-cc", text: "Runs [[Caddy]] and Restic." },
      { title: "Caddy", tags: ["Ops"], text: "TLS reverse proxy for Ollama." },
      { title: "Banner", type: "image/png", text: "base64data" }
    ]);
    const engine = new Bm25WorkerEngine(tw.wiki, { disableWorker: true });
    const exec = new WikiToolExecutor(tw.wiki, engine);

    const tax = JSON.parse((await exec.execute("list_taxonomy", "{}")).output);
    expect(tax.tags).toEqual(["Ops"]);
    expect(tax.customFields[0]).toEqual({ name: "project", count: 1 });

    const flt = JSON.parse(
      (await exec.execute("run_filter", JSON.stringify({ filter: "[tag[Ops]]", fields: ["project"] }))).output
    );
    expect(flt.totalMatches).toBe(2);

    const conn = JSON.parse((await exec.execute("get_connections", JSON.stringify({ title: "Homelab" }))).output);
    expect(conn.links).toEqual(["Caddy"]);
    expect(conn.sharedTagSiblings).toEqual(["Caddy"]);

    const bin = JSON.parse((await exec.execute("get_tiddler", JSON.stringify({ title: "Banner" }))).output);
    expect(bin.note).toContain("Binary");
  });

  it("answers simple queries in 1 LLM call via Pre-seeded Turn 1 (zero extra round trips)", async () => {
    const { tw } = createMockTw([
      { title: "Sourdough", tags: ["Baking"], text: "Country loaf uses 75% hydration." }
    ]);
    const provider = makeProvider([{ text: "Country loaf uses ''75% hydration'' ([[Sourdough]])." }]);
    const orch = new AgenticAskOrchestrator({
      wiki: tw.wiki,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      getBudget: () => ({ topK: 6, maxTotalChars: 12000 })
    });

    const result = await orch.ask({ question: "What hydration for country loaf?" });
    expect(provider.complete).toHaveBeenCalledTimes(1);
    expect(result.sources).toEqual(["Sourdough"]);
    expect(result.trace?.[0]?.tool).toBe("pre_search");
  });

  it("runs bounded multi-step tool calls, emits trace, and verifies citations from tool results", async () => {
    const { tw } = createMockTw([
      { title: "Project Alpha", tags: ["Work"], text: "Owner is Alice. Links to [[Deploy Checklist]]." },
      { title: "Deploy Checklist", tags: ["Work"], text: "Step 1: run migrations." }
    ]);
    const provider = makeProvider([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "get_connections", argumentsJson: '{"title":"Project Alpha"}' }]
      },
      {
        text: "",
        toolCalls: [{ id: "c2", name: "get_tiddler", argumentsJson: '{"title":"Deploy Checklist"}' }]
      },
      {
        text: "Step 1 is to run migrations ([[Deploy Checklist]])."
      }
    ]);

    const traces: ToolTraceStep[] = [];
    const orch = new AgenticAskOrchestrator({
      wiki: tw.wiki,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      getBudget: () => ({ topK: 4, maxTotalChars: 12000 }),
      maxToolSteps: 5
    });

    const res = await orch.askStream(
      { question: "What is step 1 of the checklist linked from Project Alpha?" },
      { onDelta: () => {}, onTrace: (s) => traces.push(s) }
    );

    expect(provider.stream).toHaveBeenCalledTimes(3);
    expect(traces.map((t) => t.tool)).toEqual(["pre_search", "get_connections", "get_tiddler"]);
    expect(res.sources).toEqual(["Deploy Checklist"]);
  });

  it("enforces maxToolSteps hard cap so runaway tool loops always terminate", async () => {
    const { tw } = createMockTw([{ title: "Note", text: "Hello" }]);
    const infiniteTool: CompletionResult = {
      text: "",
      toolCalls: [{ id: "loop", name: "list_taxonomy", argumentsJson: "{}" }]
    };
    const provider = makeProvider([infiniteTool, infiniteTool, { text: "Final bounded answer." }]);
    const orch = new AgenticAskOrchestrator({
      wiki: tw.wiki,
      getProvider: () => provider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      getBudget: () => ({ topK: 4, maxTotalChars: 12000 }),
      maxToolSteps: 2
    });

    const res = await orch.ask({ question: "Loop test" });
    // Turn 0 (tool 1), Turn 1 (tool 2), Turn 2 (tools disabled -> final answer)
    expect(provider.complete).toHaveBeenCalledTimes(3);
    const thirdCallReq = (provider.complete as ReturnType<typeof vi.fn>).mock.calls[2]?.[0];
    expect(thirdCallReq?.tools).toBeUndefined();
    expect(res.answer).toBe("Final bounded answer.");
  });
});
