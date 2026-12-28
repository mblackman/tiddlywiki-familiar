import type { ChatMessage } from "./provider";

export interface SearchHit {
  title: string;
  score: number; // normalized 0..1
  snippet: string;
  matchedFields?: string[];
}

export interface SearchResult {
  results: SearchHit[];
  totalCandidates: number;
  truncated?: boolean;
}

export interface RetrievedNote {
  title: string;
  text: string;
  tags: string[];
  score: number;
  modified?: string;
}

export interface SearchOptions {
  filter?: string;
  limit?: number;
  excludeTitle?: string;
}

export interface RetrievalEngine {
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  retrieveForAsk(
    query: string,
    opts?: { filter?: string; topK?: number; maxCharsPerNote?: number; maxTotalChars?: number }
  ): Promise<{ notes: RetrievedNote[]; totalCandidates: number; truncated: boolean }>;
  related(title: string, limit?: number): Promise<SearchResult>;
  dispose?(): void;
}

export interface ToolTraceStep {
  tool: string;
  summary: string;
  durationMs?: number;
}

export interface AskRequest {
  question: string;
  filter?: string;
  history?: ChatMessage[];
}

export interface AskResult {
  answer: string;
  sources: string[];
  truncated: boolean;
  stopped?: boolean;
  trace?: ToolTraceStep[];
}

export interface AskStreamHandlers {
  onDelta: (text: string) => void;
  onTrace?: (step: ToolTraceStep) => void;
}

export interface AskOrchestrator {
  ask(req: AskRequest, signal?: AbortSignal): Promise<AskResult>;
  askStream(
    req: AskRequest,
    handlers: AskStreamHandlers,
    signal?: AbortSignal
  ): Promise<AskResult>;
}
