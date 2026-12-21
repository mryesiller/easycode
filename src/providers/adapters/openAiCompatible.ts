import {
  AdapterContext,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  ConnectionTestResult,
  FinishReason,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  ToolCall,
  ToolDefinition,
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
  httpRaw,
  normalizeBaseUrl,
} from "./shared";

function toOpenAiMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.role === "tool" && m.toolCallId) out.tool_call_id = m.toolCallId;
    if (m.name) out.name = m.name;
    if (m.toolCalls && m.toolCalls.length > 0) {
      out.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments },
      }));
    }
    return out;
  });
}

function toOpenAiTools(tools: ToolDefinition[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      parameters: t.parameters,
    },
  }));
}

function mapFinishReason(raw: unknown): FinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool-calls";
    default:
      return "unknown";
  }
}

function parseToolCalls(raw: unknown): ToolCall[] {
  return asArray(raw)
    .filter((tc): tc is Record<string, unknown> => typeof tc === "object" && tc !== null)
    .map((tc, i) => {
      const fn = typeof tc.function === "object" && tc.function !== null
        ? (tc.function as Record<string, unknown>)
        : {};
      return {
        id: asString(tc.id) || `call_${i}`,
        name: asString(fn.name),
        arguments: asString(fn.arguments),
      };
    });
}

function buildBody(req: ChatRequest, model: string, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: toOpenAiMessages(req.messages),
  };
  if (req.tools && req.tools.length > 0) body.tools = toOpenAiTools(req.tools);
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  if (stream) body.stream = true;
  return body;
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

function jsonHeaders(ctx: AdapterContext): Record<string, string> {
  return authHeaders(ctx, (key) => ({
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
  }));
}

function headersWithContentType(ctx: AdapterContext): Record<string, string> {
  const headers = jsonHeaders(ctx);
  headers["content-type"] = "application/json";
  return headers;
}

export function createOpenAiCompatibleAdapter(): ProviderAdapter {
  const adapter: ProviderAdapter = {
    kind: "openai-compatible",

    async chat(req: ChatRequest, ctx: AdapterContext): Promise<ChatResponse> {
      const providerId = ctx.config.id;
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/chat/completions`;
      const json = await httpJson({
        url,
        method: "POST",
        headers: headersWithContentType(ctx),
        body: buildBody(req, resolveModel(req, ctx), false),
        signal: req.signal,
        providerId,
        fetchImpl: getFetch(ctx),
      });
      const root = asObject(json, providerId);
      const choices = asArray(root.choices);
      const first = choices.length > 0 ? asObject(choices[0], providerId) : {};
      const message = asObject(first.message ?? {}, providerId);
      const toolCalls = parseToolCalls(message.tool_calls);
      const usageRaw = root.usage;
      let usage: ChatUsage | undefined;
      if (typeof usageRaw === "object" && usageRaw !== null) {
        const u = usageRaw as Record<string, unknown>;
        usage = {
          inputTokens: asNumber(u.prompt_tokens),
          outputTokens: asNumber(u.completion_tokens),
        };
      }
      return {
        text: asString(message.content),
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool-calls" : mapFinishReason(first.finish_reason),
        ...(usage ? { usage } : {}),
      };
    },

    async *stream(req: ChatRequest, ctx: AdapterContext): AsyncIterable<StreamEvent> {
      const providerId = ctx.config.id;
      try {
        const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/chat/completions`;
        const res = await httpRaw({
          url,
          method: "POST",
          headers: headersWithContentType(ctx),
          body: buildBody(req, resolveModel(req, ctx), true),
          signal: req.signal,
          providerId,
          fetchImpl: getFetch(ctx),
        });
        if (!res.body) {
          throw new ProviderError({
            message: "Provider returned an empty stream body",
            providerId,
            kind: "bad-request",
            retryable: false,
          });
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finishReason: FinishReason = "unknown";
        let usage: ChatUsage | undefined;
        const pendingTools = new Map<number, { id: string; name: string; args: string }>();

        const flushTools = function* (): Generator<StreamEvent> {
          for (const [, tc] of [...pendingTools.entries()].sort((a, b) => a[0] - b[0])) {
            yield {
              type: "tool-call",
              toolCall: { id: tc.id, name: tc.name, arguments: tc.args },
            };
          }
          pendingTools.clear();
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (data === "[DONE]") {
                yield* flushTools();
                yield { type: "done", finishReason, ...(usage ? { usage } : {}) };
                return;
              }
              let chunk: Record<string, unknown>;
              try {
                chunk = asObject(JSON.parse(data) as unknown, providerId);
              } catch {
                continue;
              }
              const choices = asArray(chunk.choices);
              const first = choices.length > 0 ? asObject(choices[0], providerId) : {};
              const delta = asObject(first.delta ?? {}, providerId);
              const text = asString(delta.content);
              if (text) yield { type: "text-delta", text };
              for (const rawTc of asArray(delta.tool_calls)) {
                if (typeof rawTc !== "object" || rawTc === null) continue;
                const tc = rawTc as Record<string, unknown>;
                const index = asNumber(tc.index) ?? 0;
                const fn = typeof tc.function === "object" && tc.function !== null
                  ? (tc.function as Record<string, unknown>)
                  : {};
                const acc = pendingTools.get(index) ?? {
                  id: asString(tc.id) || `call_${index}`,
                  name: "",
                  args: "",
                };
                if (asString(tc.id)) acc.id = asString(tc.id);
                acc.name += asString(fn.name);
                acc.args += asString(fn.arguments);
                pendingTools.set(index, acc);
              }
              if (first.finish_reason != null) {
                finishReason = mapFinishReason(first.finish_reason);
              }
              if (typeof chunk.usage === "object" && chunk.usage !== null) {
                const u = chunk.usage as Record<string, unknown>;
                usage = {
                  inputTokens: asNumber(u.prompt_tokens),
                  outputTokens: asNumber(u.completion_tokens),
                };
              }
            }
          }
          yield* flushTools();
          yield { type: "done", finishReason, ...(usage ? { usage } : {}) };
        } finally {
          reader.releaseLock();
        }
      } catch (err) {
        yield { type: "error", error: toProviderError(err, providerId) };
      }
    },

    async listModels(ctx: AdapterContext): Promise<string[]> {
      const providerId = ctx.config.id;
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/models`;
      const json = await httpJson({
        url,
        headers: authHeaders(ctx, (key) => ({ authorization: `Bearer ${key}` })),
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