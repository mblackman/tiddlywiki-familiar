import { describe, expect, it, vi } from "vitest";
import { ChatStreamController } from "../../src/chat/controller";
import { ChatTranscriptManager } from "../../src/chat/transcript";
import { NoteCommandRunner, loadingStateTitle, summaryErrorTitle } from "../../src/commands/noteCommands";
import { Bm25WorkerEngine } from "../../src/retrieval/workerClient";
import type { CompletionResult, LLMProvider } from "../../src/types/provider";
import type { AskOrchestrator, AskResult } from "../../src/types/retrieval";
import { createMockTw } from "./helpers/mockWiki";

describe("ChatStreamController & ChatTranscriptManager", () => {
  it("writes native wikitext turns (no text/markdown) with per-turn sources", async () => {
    const { tw } = createMockTw();
    const transcript = new ChatTranscriptManager(tw);
    const orchestrator: AskOrchestrator = {
      ask: vi.fn(),
      askStream: vi.fn(async (_req, handlers) => {
        handlers.onDelta("See [[Note A]] for details.");
        return { answer: "See [[Note A]] for details.", sources: ["Note A"], truncated: false };
      })
    };
    const controller = new ChatStreamController({ tw, orchestrator, transcript });

    transcript.appendTurn("user", "What is in Note A?");
    await controller.runStream({
      key: "sidebar",
      question: "What is in Note A?",
      history: [],
      note: null,
      answerState: "$:/state/familiar/answer",
      askingState: "$:/state/familiar/asking"
    });

    const assistantTid = tw.wiki.getTiddler("$:/temp/familiar/chat/000002");
    expect(assistantTid?.fields.type).toBeUndefined();
    expect(assistantTid?.fields.text).toBe("See [[Note A]] for details.");
    expect(assistantTid?.fields.sources).toBe("[[Note A]]");
  });

  it("preserves partial text with //(stopped)// when cancelled mid-stream", async () => {
    const { tw } = createMockTw();
    const transcript = new ChatTranscriptManager(tw);
    const orchestrator: AskOrchestrator = {
      ask: vi.fn(),
      askStream: vi.fn(
        (_req, handlers, signal) =>
          new Promise<AskResult>((_resolve, reject) => {
            handlers.onDelta("Partial answer so far");
            signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          })
      )
    };
    const controller = new ChatStreamController({ tw, orchestrator, transcript });

    const runPromise = controller.runStream({
      key: "sidebar",
      question: "Long question",
      history: [],
      note: null,
      answerState: "$:/state/familiar/answer",
      askingState: "$:/state/familiar/asking"
    });

    expect(controller.cancel("sidebar")).toBe(true);
    await runPromise;

    const saved = tw.wiki.getTiddler("$:/temp/familiar/chat/000001");
    expect(saved?.fields.text).toBe("Partial answer so far\n\n//(stopped)//");
    expect(tw.wiki.getTiddlerText("$:/state/familiar/asking")).toBe("no");
    expect(tw.wiki.getTiddlerText("$:/state/familiar/answer")).toBe("");
  });
});

describe("NoteCommandRunner", () => {
  it("isolates per-note loading states and surfaces per-note summary errors", async () => {
    const { tw } = createMockTw([
      { title: "Note A", text: "Alpha content" },
      { title: "Note B", text: "Beta content" }
    ]);

    let resolveA!: (val: CompletionResult) => void;
    const provider: LLMProvider = {
      config: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "k",
        requiresApiKey: true,
        adapter: "gemini-native"
      },
      complete: vi.fn((req): Promise<CompletionResult> => {
        if (req.messages[0]?.content.includes("Note A")) {
          return new Promise<CompletionResult>((r) => { resolveA = r; });
        }
        return Promise.reject(new Error("Rate limit"));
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

    const pA = runner.runSummarize("Note A");
    const pB = runner.runSummarize("Note B");

    expect(tw.wiki.getTiddlerText(loadingStateTitle("summarize", "Note A"))).toBe("yes");
    await pB;
    // Note B failed and cleared its own spinner without clobbering Note A's spinner.
    expect(tw.wiki.tiddlerExists(loadingStateTitle("summarize", "Note B"))).toBe(false);
    expect(tw.wiki.getTiddlerText(summaryErrorTitle("Note B"))).toBe("Rate limit");
    expect(tw.wiki.getTiddlerText(loadingStateTitle("summarize", "Note A"))).toBe("yes");

    resolveA({ text: "Concise summary of A." });
    await pA;
    expect(tw.wiki.tiddlerExists(loadingStateTitle("summarize", "Note A"))).toBe(false);
    expect(tw.wiki.getTiddler("Note A")?.fields.summary).toBe("Concise summary of A.");
  });

  it("inserts summary and tasks as native TW5 wikitext idempotently", () => {
    const { tw } = createMockTw([
      { title: "Work", text: "Initial body", summary: "Short summary." },
      { title: "$:/temp/familiar/tasks/Work", text: "* Ship Phase 1\n* Verify build" }
    ]);
    const runner = new NoteCommandRunner({
      tw,
      getProvider: () => ({}) as LLMProvider,
      retrieval: new Bm25WorkerEngine(tw.wiki, { disableWorker: true }),
      getRelatedCount: () => 5
    });

    expect(runner.insertSummary("Work")).toBe(true);
    expect(runner.insertSummary("Work")).toBe(false);
    expect(tw.wiki.getTiddlerText("Work")).toContain("<<<.tc-quote");

    expect(runner.insertTasks("Work")).toBe(true);
    expect(runner.insertTasks("Work")).toBe(false);
    expect(tw.wiki.getTiddlerText("Work")).toContain("!! Tasks\n\n* Ship Phase 1");
  });
});
