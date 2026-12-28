import type { ChatMessage, LLMProvider } from "../types/provider";
import type {
  AskOrchestrator,
  AskRequest,
  AskResult,
  AskStreamHandlers,
  RetrievalEngine
} from "../types/retrieval";
import { extractCitations } from "../prompts/citations";
import { ASK_SYSTEM_PROMPT, buildAskUserPrompt } from "../prompts/wikitext";

export interface OrchestratorOptions {
  getProvider: () => LLMProvider;
  retrieval: RetrievalEngine;
  getBudget: () => { topK: number; maxTotalChars: number; maxCharsPerNote?: number };
}

export class SimpleAskOrchestrator implements AskOrchestrator {
  private readonly getProvider: () => LLMProvider;
  private readonly retrieval: RetrievalEngine;
  private readonly getBudget: () => { topK: number; maxTotalChars: number; maxCharsPerNote?: number };

  constructor(opts: OrchestratorOptions) {
    this.getProvider = opts.getProvider;
    this.retrieval = opts.retrieval;
    this.getBudget = opts.getBudget;
  }

  private async prepareMessages(req: AskRequest): Promise<{
    messages: ChatMessage[];
    allowedTitles: string[];
    truncated: boolean;
    emptyReason?: string;
  }> {
    const budget = this.getBudget();
    const { notes, truncated } = await this.retrieval.retrieveForAsk(req.question, {
      filter: req.filter,
      topK: budget.topK,
      maxTotalChars: budget.maxTotalChars,
      maxCharsPerNote: budget.maxCharsPerNote ?? 4000
    });

    if (notes.length === 0) {
      return {
        messages: [],
        allowedTitles: [],
        truncated: false,
        emptyReason: "There are no matching text notes in this wiki to answer from."
      };
    }

    const history = (req.history ?? []).slice(-10).map((m) => ({
      role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: m.content.slice(0, 2000)
    }));

    const userPrompt = buildAskUserPrompt(req.question, notes);
    return {
      messages: [...history, { role: "user", content: userPrompt }],
      allowedTitles: notes.map((n) => n.title),
      truncated
    };
  }

  async ask(req: AskRequest, signal?: AbortSignal): Promise<AskResult> {
    const prepared = await this.prepareMessages(req);
    if (prepared.emptyReason) {
      return { answer: prepared.emptyReason, sources: [], truncated: false };
    }
    const provider = this.getProvider();
    const res = await provider.complete(
      {
        system: ASK_SYSTEM_PROMPT,
        messages: prepared.messages
      },
      signal
    );
    const answer = res.text.trim() || "The AI model returned no answer for this question.";
    return {
      answer,
      sources: extractCitations(answer, prepared.allowedTitles),
      truncated: prepared.truncated
    };
  }

  async askStream(
    req: AskRequest,
    handlers: AskStreamHandlers,
    signal?: AbortSignal
  ): Promise<AskResult> {
    const prepared = await this.prepareMessages(req);
    if (prepared.emptyReason) {
      handlers.onDelta(prepared.emptyReason);
      return { answer: prepared.emptyReason, sources: [], truncated: false };
    }
    const provider = this.getProvider();
    const res = await provider.stream(
      {
        system: ASK_SYSTEM_PROMPT,
        messages: prepared.messages
      },
      handlers.onDelta,
      signal
    );
    const answer = res.text.trim() || "The AI model returned no answer for this question.";
    return {
      answer,
      sources: extractCitations(answer, prepared.allowedTitles),
      truncated: prepared.truncated
    };
  }
}
