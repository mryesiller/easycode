import {
  AdapterContext,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ConnectionTestResult,
  FinishReason,
  ProviderAdapter,
  ProviderError,
  ToolCall,
  toProviderError,
} from "../types";
import {
  asArray,
  asNumber,
  asObject,
  asString,
  authHeaders,
  getFetch,
  httpJson,
  normalizeBaseUrl,
  parseJsonArguments,
} from "./shared";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 4096;

function headers(ctx: AdapterContext, json: boolean): Record<string, string> {
  const headers = authHeaders(ctx, (key) => ({
    "x-api-key": key,
    "anthropic-version": ANTHROPIC_VERSION,
  }));
  headers["anthropic-version"] = ANTHROPIC_VERSION;
  if (json) headers["content-type"] = "application/json";
  return headers;
}

function toAnthropicMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "",
            content: m.content,
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: parseJsonArguments(tc.arguments),
        });
      }
      out.push({ role: "assistant", content: blocks.length > 0 ? blocks : m.content });
      continue;
    }
    out.push({ role: "user", content: m.content });
  }
  return out;
}

function mapStopReason(raw: unknown): FinishReason {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool-calls";
    default:
      return "unknown";
  }
}

function resolveModel(req: ChatRequest, ctx: AdapterContext): string {
  const model = req.model ?? ctx.config.models[0];
  if (!model) {
    throw new ProviderError({
      message: `No model configured for provider "${ctx.config.id}"`,
      providerId: ctx.config.id,
      kind: "config",
      retryable: false,
    });
  }
  return model;
}

export function createAnthropicAdapter(): ProviderAdapter {
  const adapter: ProviderAdapter = {
    kind: "anthropic",

    async chat(req: ChatRequest, ctx: AdapterContext): Promise<ChatResponse> {
      const providerId = ctx.config.id;
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/v1/messages`;
      const system = req.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .filter((c) => c.length > 0)
        .join("\n\n");
      const body: Record<string, unknown> = {
        model: resolveModel(req, ctx),
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        messages: toAnthropicMessages(req.messages),
      };
      if (system) body.system = system;
      if (req.temperature !== undefined) body.temperature = req.temperature;
      if (req.tools && req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          input_schema: t.parameters,
        }));
      }
      const json = await httpJson({
        url,
        method: "POST",
        headers: headers(ctx, true),
        body,
        signal: req.signal,
        providerId,
        fetchImpl: getFetch(ctx),
      });
      const root = asObject(json, providerId);
      let text = "";
      const toolCalls: ToolCall[] = [];
      for (const rawBlock of asArray(root.content)) {
        if (typeof rawBlock !== "object" || rawBlock === null) continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "text") {
          text += asString(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: asString(block.id) || `call_${toolCalls.length}`,
            name: asString(block.name),
            arguments: JSON.stringify(block.input ?? {}),
          });
        }
      }
      let usage;
      if (typeof root.usage === "object" && root.usage !== null) {
        const u = root.usage as Record<string, unknown>;
        usage = {
          inputTokens: asNumber(u.input_tokens),
          outputTokens: asNumber(u.output_tokens),
        };
      }
      return {
        text,
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool-calls" : mapStopReason(root.stop_reason),
        ...(usage ? { usage } : {}),
      };
    },

    async listModels(ctx: AdapterContext): Promise<string[]> {
      const providerId = ctx.config.id;
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/v1/models`;
      const json = await httpJson({
        url,
        headers: headers(ctx, false),
        providerId,
        fetchImpl: getFetch(ctx),
      });
      const root = asObject(json, providerId);
      return asArray(root.data)
        .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null)
        .map((m) => asString(m.id))
        .filter((id) => id.length > 0);
    },

    async testConnection(ctx: AdapterContext): Promise<ConnectionTestResult> {
      const started = Date.now();
      try {
        const models = await adapter.listModels!(ctx);
        return {
          ok: true,
          latencyMs: Date.now() - started,
          message: `Connected; ${models.length} model(s) available`,
        };
      } catch (err) {
        const pe = toProviderError(err, ctx.config.id);
        return { ok: false, latencyMs: Date.now() - started, message: pe.message };
      }
    },
  };
  return adapter;
}