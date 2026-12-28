import { LLMError, type ChatMessage } from "../types/provider";
import type { AskOrchestrator, ToolTraceStep } from "../types/retrieval";
import type { TwGlobal } from "../types/tw";
import { sanitizeWikitextOutput } from "../prompts/citations";
import type { ChatTranscriptManager } from "./transcript";

export const STREAM_FLUSH_MS = 120;

export interface StreamTarget {
  key: string; // "sidebar" or `note:${title}`
  question: string;
  filter?: string;
  history: ChatMessage[];
  note: string | null;
  answerState: string;
  askingState: string;
  traceState?: string;
}

export function formatAskError(err: unknown): string {
  if (err instanceof LLMError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export class ChatStreamController {
  private readonly tw: TwGlobal;
  private readonly orchestrator: AskOrchestrator;
  private readonly transcript: ChatTranscriptManager;
  private readonly active = new Map<string, AbortController>();
  private readonly dbg: (msg: string) => void;

  constructor(opts: {
    tw: TwGlobal;
    orchestrator: AskOrchestrator;
    transcript: ChatTranscriptManager;
    dbg?: (msg: string) => void;
  }) {
    this.tw = opts.tw;
    this.orchestrator = opts.orchestrator;
    this.transcript = opts.transcript;
    this.dbg = opts.dbg ?? (() => {});
  }

  private setState(title: string, text: string): void {
    this.tw.wiki.addTiddler(new this.tw.Tiddler({ title, text }));
  }

  isActive(key: string): boolean {
    return this.active.has(key);
  }

  cancel(key: string): boolean {
    const controller = this.active.get(key);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const controller of this.active.values()) {
      controller.abort();
    }
  }

  async runStream(target: StreamTarget): Promise<void> {
    if (this.active.has(target.key)) return;
    const controller = new AbortController();
    this.active.set(target.key, controller);

    let accumulated = "";
    const traceLines: string[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushAnswer = () => {
      flushTimer = null;
      this.setState(target.answerState, sanitizeWikitextOutput(accumulated));
    };

    const formatTrace = (steps: ToolTraceStep[] | undefined, fallbackLines: string[]): string => {
      if (steps && steps.length > 0) {
        return steps
          .map((s) => `* ''${s.tool}'': ${s.summary}${s.durationMs !== undefined ? ` (${s.durationMs}ms)` : ""}`)
          .join("\n");
      }
      return fallbackLines.join("\n");
    };

    try {
      const result = await this.orchestrator.askStream(
        {
          question: target.question,
          filter: target.filter,
          history: target.history
        },
        {
          onDelta: (delta) => {
            accumulated += delta;
            if (!flushTimer) {
              flushTimer = setTimeout(flushAnswer, STREAM_FLUSH_MS);
            }
          },
          onTrace: (step) => {
            traceLines.push(
              `* ''${step.tool}'': ${step.summary}${step.durationMs !== undefined ? ` (${step.durationMs}ms)` : ""}`
            );
            if (target.traceState) {
              this.setState(target.traceState, traceLines.join("\n"));
            }
          }
        },
        controller.signal
      );

      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }

      const answer = result.answer || "(no answer)";
      const traceText = formatTrace(result.trace, traceLines);
      this.transcript.appendTurn("assistant", answer, result.sources, target.note, traceText);
      this.setState(target.answerState, "");
      if (target.traceState) this.setState(target.traceState, "");
      this.setState(target.askingState, "no");
      this.dbg(`ask ok; answer=${answer.length} chars sources=${result.sources.length}`);
    } catch (err) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const aborted =
        controller.signal.aborted ||
        (err instanceof LLMError && err.code === "aborted") ||
        (err instanceof Error && err.name === "AbortError");

      if (aborted) {
        // Locked decision: keep partial streamed text as an assistant turn ending with //(stopped)//.
        // If zero text arrived yet, clear silently.
        const partial = sanitizeWikitextOutput(accumulated.trim());
        if (partial.length > 0) {
          this.transcript.appendTurn(
            "assistant",
            `${partial}\n\n//(stopped)//`,
            [],
            target.note,
            traceLines.join("\n")
          );
        }
        this.setState(target.answerState, "");
        if (target.traceState) this.setState(target.traceState, "");
        this.setState(target.askingState, "no");
        this.dbg(`ask stopped by user (partial=${partial.length} chars)`);
        return;
      }

      const msg = formatAskError(err);
      this.dbg(`ask FAILED: ${msg}`);
      this.setState(target.answerState, `//${msg}//`);
      if (target.traceState) this.setState(target.traceState, "");
      this.setState(target.askingState, "no");
    } finally {
      this.active.delete(target.key);
    }
  }
}
