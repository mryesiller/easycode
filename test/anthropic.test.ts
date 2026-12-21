import { describe, expect, it, vi } from "vitest";
import {
  AdapterContext,
  ChatRequest,
  ProviderConfig,
  createAnthropicAdapter,
} from "../src/providers";

const config: ProviderConfig = {
  id: "an",
  kind: "anthropic",
  label: "Anthropic",
  baseUrl: "https://api.anthropic.com/",
  models: ["claude-test"],
  requiresApiKey: true,
};

function ctx(fetchMock: ReturnType<typeof vi.fn>): AdapterContext {
  return { config, apiKey: "unit-test-key", fetch: fetchMock as unknown as typeof fetch };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const request: ChatRequest = {
  messages: [
    { role: "system", content: "system prompt" },
    { role: "user", content: "hi" },
  ],
  maxTokens: 256,
};

describe("anthropic adapter", () => {
  it("posts to /v1/messages with x-api-key and anthropic-version, system separated", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        content: [{ type: "text", text: "hello" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 3, output_tokens: 4 },
      }),
    );
    const adapter = createAnthropicAdapter();
    const res = await adapter.chat(request, ctx(fetchMock));
    expect(res.text).toBe("hello");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ inputTokens: 3, outputTokens: 4 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("unit-test-key");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers.authorization).toBeUndefined();
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("claude-test");
    expect(body.max_tokens).toBe(256);
    expect(body.system).toBe("system prompt");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("maps tools to input_schema and parses tool_use blocks", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        content: [
          { type: "text", text: "using a tool" },
          { type: "tool_use", id: "tu_1", name: "run", input: { cmd: "ls" } },
        ],
        stop_reason: "tool_use",
      }),
    );
    const adapter = createAnthropicAdapter();
    const res = await adapter.chat(
      {
        ...request,
        tools: [{ name: "run", description: "Run", parameters: { type: "object" } }],
      },
      ctx(fetchMock),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as {
      tools: unknown[];
    };
    expect(body.tools).toEqual([
      { name: "run", description: "Run", input_schema: { type: "object" } },
    ]);
    expect(res.toolCalls).toEqual([
      { id: "tu_1", name: "run", arguments: '{"cmd":"ls"}' },
    ]);
    expect(res.finishReason).toBe("tool-calls");
    expect(res.text).toBe("using a tool");
  });

  it("maps assistant toolCalls and tool results to Anthropic blocks", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
    );
    const adapter = createAnthropicAdapter();
    await adapter.chat(
      {
        messages: [
          {
            role: "assistant",
            content: "thinking",
            toolCalls: [{ id: "tu_1", name: "run", arguments: '{"cmd":"ls"}' }],
          },
          { role: "tool", content: "file list", toolCallId: "tu_1" },
        ],
      },
      ctx(fetchMock),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as {
      messages: Record<string, unknown>[];
    };
    expect(body.messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "thinking" },
        { type: "tool_use", id: "tu_1", name: "run", input: { cmd: "ls" } },
      ],
    });
    expect(body.messages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file list" }],
    });
  });

  it("defaults max_tokens when not provided", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ content: [], stop_reason: "end_turn" }),
    );
    const adapter = createAnthropicAdapter();
    await adapter.chat({ messages: [{ role: "user", content: "hi" }] }, ctx(fetchMock));
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as Record<string, unknown>;
    expect(body.max_tokens).toBe(4096);
  });
});