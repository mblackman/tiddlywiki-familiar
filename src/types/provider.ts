export type ProviderId = "gemini" | "openai" | "openrouter" | "openai-compatible";

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
  requiresApiKey: boolean;
  adapter: "gemini-native" | "openai-compat";
  corsHint?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface CompletionRequest {
  system?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  tools?: ToolDefinition[];
  responseFormatJson?: boolean;
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface CompletionResult {
  text: string;
  toolCalls?: ToolCall[];
  usage?: UsageInfo;
  finishReason?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  model?: string;
}

export type LLMErrorCode =
  | "missing_key"
  | "auth"
  | "rate_limit"
  | "cors_or_network"
  | "aborted"
  | "invalid_request"
  | "provider_error";

export class LLMError extends Error {
  readonly code: LLMErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: LLMErrorCode,
    message: string,
    opts?: { status?: number; retryable?: boolean; cause?: unknown }
  ) {
    super(message);
    this.name = "LLMError";
    this.code = code;
    this.status = opts?.status;
    this.retryable = opts?.retryable ?? false;
    if (opts?.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

export interface ResolvedProviderConfig {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  apiKey: string;
  requiresApiKey: boolean;
  adapter: "gemini-native" | "openai-compat";
}

export interface LLMProvider {
  readonly config: ResolvedProviderConfig;
  complete(req: CompletionRequest, signal?: AbortSignal): Promise<CompletionResult>;
  stream(
    req: CompletionRequest,
    onDelta: (text: string) => void,
    signal?: AbortSignal
  ): Promise<CompletionResult>;
  testConnection(signal?: AbortSignal): Promise<ConnectionTestResult>;
}
