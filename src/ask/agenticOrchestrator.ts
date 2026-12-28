import type { ChatMessage, LLMProvider } from "../types/provider";
import type {
  AskOrchestrator,
  AskRequest,
  AskResult,
  AskStreamHandlers,
  RetrievalEngine,
  ToolTraceStep
} from "../types/retrieval";
import type { TwWiki } from "../types/tw";
import { extractCitations, linkifyKnownTitles, sanitizeWikitextOutput } from "../prompts/citations";
import { ASK_SYSTEM_PROMPT, buildAskUserPrompt } from "../prompts/wikitext";
import { WIKI_TOOL_DEFINITIONS, WikiToolExecutor } from "./wikiTools";

const AGENTIC_SYSTEM_PROMPT = [
  ASK_SYSTEM_PROMPT,
  "",
  "Tool usage rules:",
  "- Compact pre-searched notes are provided on Turn 1. If they already answer the user's question directly, answer immediately without calling tools.",
  "- For broad overview questions (e.g. 'what do we have about X?'), consider calling list_taxonomy or run_filter to catch related tagged notes that use different wording.",
  "- Use the read-only wiki tools when you need exact counts, filter queries, custom fields, backlinks, or deeper note contents.",
  "- Keep tool calls concise and focused; stop calling tools as soon as you have enough evidence."
].join("\n");

export interface AgenticOrchestratorOptions {
  wiki: TwWiki;
  getProvider: () => LLMProvider;
  retrieval: RetrievalEngine;
  getBudget: () => { topK: number; maxTotalChars: number; maxCharsPerNote?: number };
  maxToolSteps?: number;
}

export class AgenticAskOrchestrator implements AskOrchestrator {
  private readonly getProvider: () => LLMProvider;
  private readonly retrieval: RetrievalEngine;
  private readonly toolExecutor: WikiToolExecutor;
  private readonly getBudget: () => { topK: number; maxTotalChars: number; maxCharsPerNote?: number };
  private readonly maxToolSteps: number;

  constructor(opts: AgenticOrchestratorOptions) {
    this.getProvider = opts.getProvider;
    this.retrieval = opts.retrieval;
    this.toolExecutor = new WikiToolExecutor(opts.wiki, opts.retrieval);
    this.getBudget = opts.getBudget;
    this.maxToolSteps = opts.maxToolSteps ?? 5;
  }

  private async runLoop(
    req: AskRequest,
    streamHandlers?: AskStreamHandlers,
    signal?: AbortSignal
  ): Promise<AskResult> {
    const budget = this.getBudget();
    const trace: ToolTraceStep[] = [];
    const discoveredTitles = new Set<string>();

    // Pre-seeded Turn 1: fast local BM25F (~3ms) so simple questions finish in 1 LLM call.
    const t0 = Date.now();
    const seed = await this.retrieval.retrieveForAsk(req.question, {
      filter: req.filter,
      topK: Math.min(budget.topK, 6),
      maxCharsPerNote: Math.min(budget.maxCharsPerNote ?? 4000, 2600),
      maxTotalChars: Math.min(budget.maxTotalChars, 14000)
    });
    for (const n of seed.notes) discoveredTitles.add(n.title);

    const seedStep: ToolTraceStep = {
      tool: "pre_search",
      summary: `seeded ${seed.notes.length} note(s) from ${seed.totalCandidates} candidate(s)`,
      durationMs: Date.now() - t0
    };
    trace.push(seedStep);
    streamHandlers?.onTrace?.(seedStep);

    const history = (req.history ?? []).slice(-10).map((m) => ({
      role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: m.content.slice(0, 2000)
    }));

    const turn1Content =
      seed.notes.length > 0
        ? buildAskUserPrompt(req.question, seed.notes)
        : `No pre-matched notes were found for this query (filter: ${req.filter || "none"}). Use wiki tools if helpful to inspect the wiki.\n\nQuestion: ${req.question}`;

    const messages: ChatMessage[] = [...history, { role: "user", content: turn1Content }];
    const provider = this.getProvider();

    let finalAnswer = "";
    for (let step = 0; step <= this.maxToolSteps; step++) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const allowTools = step < this.maxToolSteps;
      const completionReq = {
        system: AGENTIC_SYSTEM_PROMPT,
        messages,
        tools: allowTools ? WIKI_TOOL_DEFINITIONS : undefined
      };

      const res = streamHandlers
        ? await provider.stream(completionReq, streamHandlers.onDelta, signal)
        : await provider.complete(completionReq, signal);

      if (res.toolCalls && res.toolCalls.length > 0 && allowTools) {
        messages.push({
          role: "assistant",
          content: res.text || "",
          toolCalls: res.toolCalls
        });

        for (const call of res.toolCalls) {
          const callStart = Date.now();
          const outcome = await this.toolExecutor.execute(call.name, call.argumentsJson);
          for (const title of outcome.discoveredTitles) discoveredTitles.add(title);

          const stepInfo: ToolTraceStep = {
            tool: call.name,
            summary: outcome.summary,
            durationMs: Date.now() - callStart
          };
          trace.push(stepInfo);
          streamHandlers?.onTrace?.(stepInfo);

          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: outcome.output.slice(0, 8000)
          });
        }
        continue;
      }

      finalAnswer = res.text.trim();
      break;
    }

    const rawAnswer = finalAnswer || "The AI model returned no answer for this question.";
    const answer = linkifyKnownTitles(sanitizeWikitextOutput(rawAnswer), discoveredTitles);
    return {
      answer,
      sources: extractCitations(answer, discoveredTitles),
      truncated: seed.truncated,
      trace
    };
  }

  ask(req: AskRequest, signal?: AbortSignal): Promise<AskResult> {
    return this.runLoop(req, undefined, signal);
  }

  askStream(
    req: AskRequest,
    handlers: AskStreamHandlers,
    signal?: AbortSignal
  ): Promise<AskResult> {
    return this.runLoop(req, handlers, signal);
  }
}
