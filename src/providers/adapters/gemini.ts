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

// The API key travels only in the x-goog-api-key header, never in the URL,
// so it cannot leak through request logs or error messages containing URLs.
function headers(ctx: AdapterContext, json: boolean): Record<string, string> {
  const headers = authHeaders(ctx, (key) => ({ "x-goog-api-key": key }));
  if (json) headers["content-type"] = "application/json";
  return headers;
}

function functionResponsePayload(content: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return { result: content };
}

function toGeminiContents(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      out.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: m.name ?? "tool",
              response: functionResponsePayload(m.content),
            },
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: { name: tc.name, args: parseJsonArguments(tc.arguments) },
        });
      }
      out.push({ role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] });
      continue;
    }
    out.push({ role: "user", parts: [{ text: m.content }] });
  }
  return out;
}

function mapFinishReason(raw: unknown): FinishReason {
  switch (raw) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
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

export function createGeminiAdapter(): ProviderAdapter {
  const adapter: ProviderAdapter = {
    kind: "gemini",

    async chat(req: ChatRequest, ctx: AdapterContext): Promise<ChatResponse> {
      const providerId = ctx.config.id;
      const model = resolveModel(req, ctx);
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const systemText = req.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .filter((c) => c.length > 0)
        .join("\n\n");
      const body: Record<string, unknown> = {
        contents: toGeminiContents(req.messages),
      };
      if (systemText) {
        body.systemInstruction = { parts: [{ text: systemText }] };
      }
      if (req.tools && req.tools.length > 0) {
        body.tools = [
          {
            functionDeclarations: req.tools.map((t) => ({
              name: t.name,
              ...(t.description !== undefined ? { description: t.description } : {}),
              parameters: t.parameters,
            })),
          },
        ];
      }
      const generationConfig: Record<string, unknown> = {};
      if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
      if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
      if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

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
      const candidates = asArray(root.candidates);
      const first = candidates.length > 0 ? asObject(candidates[0], providerId) : {};
      const content = asObject(first.content ?? {}, providerId);
      let text = "";
      const toolCalls: ToolCall[] = [];
      for (const rawPart of asArray(content.parts)) {
        if (typeof rawPart !== "object" || rawPart === null) continue;
        const part = rawPart as Record<string, unknown>;
        if (typeof part.text === "string") {
          text += part.text;
        } else if (typeof part.functionCall === "object" && part.functionCall !== null) {
          const fc = part.functionCall as Record<string, unknown>;
          toolCalls.push({
            id: `call_${toolCalls.length}`,
            name: asString(fc.name),
            arguments: JSON.stringify(fc.args ?? {}),
          });
        }
      }
      let usage;
      if (typeof root.usageMetadata === "object" && root.usageMetadata !== null) {
        const u = root.usageMetadata as Record<string, unknown>;
        usage = {
          inputTokens: asNumber(u.promptTokenCount),
          outputTokens: asNumber(u.candidatesTokenCount),
        };
      }
      return {
        text,
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool-calls" : mapFinishReason(first.finishReason),
        ...(usage ? { usage } : {}),
      };
    },

    async listModels(ctx: AdapterContext): Promise<string[]> {
      const providerId = ctx.config.id;
      const url = `${normalizeBaseUrl(ctx.config.baseUrl)}/v1beta/models`;
      const json = await httpJson({
        url,
        headers: headers(ctx, false),
        providerId,
        fetchImpl: getFetch(ctx),
      });
      const root = asObject(json, providerId);
      return asArray(root.models)
        .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null)
        .map((m) => asString(m.name).replace(/^models\//, ""))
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