export type ProviderKind = "openai-compatible" | "anthropic" | "gemini";

export const PROVIDER_KINDS: readonly ProviderKind[] = [
  "openai-compatible",
  "anthropic",
  "gemini",
];

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string;
  models: string[];
  requiresApiKey: boolean;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface ModelRef {
  providerId: string;
  model: string;
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments. */
  arguments: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema for the tool arguments. */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Selected model; adapters fall back to config.models[0] when absent. */
  model?: string;
}

export interface ChatUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export type FinishReason = "stop" | "length" | "tool-calls" | "unknown";

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage?: ChatUsage;
}

export type StreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "tool-call"; toolCall: ToolCall }
  | { type: "done"; finishReason: FinishReason; usage?: ChatUsage }
  | { type: "error"; error: ProviderError };

export interface AdapterContext {
  config: ProviderConfig;
  apiKey?: string;
  fetch?: typeof fetch;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  listModels?(ctx: AdapterContext): Promise<string[]>;
  chat(req: ChatRequest, ctx: AdapterContext): Promise<ChatResponse>;
  stream?(req: ChatRequest, ctx: AdapterContext): AsyncIterable<StreamEvent>;
  testConnection(ctx: AdapterContext): Promise<ConnectionTestResult>;
}

export type ProviderErrorKind =
  | "auth"
  | "rate-limit"
  | "server"
  | "network"
  | "bad-request"
  | "aborted"
  | "config"
  | "unknown";

export interface ProviderErrorOptions {
  message: string;
  providerId: string;
  kind: ProviderErrorKind;
  retryable: boolean;
  status?: number;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly providerId: string;
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(options: ProviderErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "ProviderError";
    this.providerId = options.providerId;
    this.kind = options.kind;
    this.retryable = options.retryable;
    this.status = options.status;
  }
}

export function classifyHttpStatus(status: number): {
  kind: ProviderErrorKind;
  retryable: boolean;
} {
  if (status === 401 || status === 403) return { kind: "auth", retryable: true };
  if (status === 429) return { kind: "rate-limit", retryable: true };
  if (status >= 500) return { kind: "server", retryable: true };
  return { kind: "bad-request", retryable: false };
}

export function toProviderError(err: unknown, providerId: string): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Error && err.name === "AbortError") {
    return new ProviderError({
      message: "Request aborted",
      providerId,
      kind: "aborted",
      retryable: false,
      cause: err,
    });
  }
  if (err instanceof TypeError) {
    return new ProviderError({
      message: `Network error: ${err.message}`,
      providerId,
      kind: "network",
      retryable: true,
      cause: err,
    });
  }
  return new ProviderError({
    message: err instanceof Error ? err.message : String(err),
    providerId,
    kind: "unknown",
    retryable: false,
    cause: err,
  });
}

const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidProviderId(id: string): boolean {
  return PROVIDER_ID_RE.test(id);
}

export type ProviderAdapterFactory = (config: ProviderConfig) => ProviderAdapter;

export interface ProviderRegistry {
  register(id: string, factory: ProviderAdapterFactory): void;
  unregister(id: string): boolean;
  get(id: string): ProviderAdapterFactory | undefined;
  list(): string[];
  createAdapter(config: ProviderConfig): ProviderAdapter;
}

export class ProviderRegistryImpl implements ProviderRegistry {
  private readonly factories = new Map<string, ProviderAdapterFactory>();

  register(id: string, factory: ProviderAdapterFactory): void {
    if (!id) throw new Error("Factory id must be a non-empty string");
    this.factories.set(id, factory);
  }

  unregister(id: string): boolean {
    return this.factories.delete(id);
  }

  get(id: string): ProviderAdapterFactory | undefined {
    return this.factories.get(id);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  createAdapter(config: ProviderConfig): ProviderAdapter {
    const factory = this.factories.get(config.kind);
    if (!factory) {
      throw new ProviderError({
        message: `No adapter factory registered for provider kind "${config.kind}"`,
        providerId: config.id,
        kind: "config",
        retryable: false,
      });
    }
    return factory(config);
  }
}

export interface FallbackChainConfig {
  role: string;
  chain: ModelRef[];
}

export interface RoleModelAssignment {
  role: string;
  primary: ModelRef;
  fallbacks: ModelRef[];
}