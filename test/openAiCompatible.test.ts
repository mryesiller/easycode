import { describe, expect, it, vi } from "vitest";
import {
  AdapterContext,
  ChatRequest,
  ProviderConfig,
  ProviderError,
  StreamEvent,
  createOpenAiCompatibleAdapter,
} from "../src/providers";

const config: ProviderConfig = {
  id: "oa",
  kind: "openai-compatible",
  label: "OA",
  baseUrl: "https://api.test/v1/",
  models: ["m1"],
  requiresApiKey: true,
};

function ctx(overrides: Partial<AdapterContext> = {}): AdapterContext {
  return { config, apiKey: "unit-test-key", ...overrides };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const request: ChatRequest = {
  messages: [
    { role: "system", content: "be nice" },
    { role: "user", content: "hi" },
  ],
  temperature: 0.2,
  maxTokens: 100,
};

function mockFetch(response: Response) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response);
}

describe("openai-compatible adapter", () => {
  it("posts to /chat/completions with bearer auth and normalized base URL", async () => {
    const fetchMock = mockFetch(
      jsonResponse({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }),
    );
    const adapter = createOpenAiCompatibleAdapter();
    const res = await adapter.chat(request, ctx({ fetch: fetchMock as unknown as typeof fetch }));
    expect(res.text).toBe("hello");
    expect(res.finishReason).toBe("stop");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.test/v1/chat/completions");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer unit-test-key");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.model).toBe("m1");
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(100);
    expect(body.messages).toEqual([
      { role: "system", content: "be nice" },
      { role: "user", content: "hi" },
    ]);
  });

  it("omits Authorization when no key is present (local servers)", async () => {
    const fetchMock = mockFetch(
      jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
    );
    const adapter = createOpenAiCompatibleAdapter();
    await adapter.chat(request, ctx({ apiKey: undefined, fetch: fetchMock as unknown as typeof fetch }));
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("merges extra configured headers", async () => {
    const fetchMock = mockFetch(
      jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
    );
    const adapter = createOpenAiCompatibleAdapter();
    await adapter.chat(
      request,
      ctx({
        config: { ...config, headers: { "x-custom": "1" } },
        fetch: fetchMock as unknown as typeof fetch,
      }),
    );
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers["x-custom"]).toBe("1");
    expect(headers.authorization).toBe("Bearer unit-test-key");
  });

  it("maps tools to OpenAI function format and parses tool_calls", async () => {
    const fetchMock = mockFetch(
      jsonResponse({
        choices: [
          {
            message: {
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "run", arguments: '{"cmd":"ls"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
    const adapter = createOpenAiCompatibleAdapter();
    const res = await adapter.chat(
      {
        ...request,
        tools: [
          { name: "run", description: "Run a command", parameters: { type: "object" } },
        ],
      },
      ctx({ fetch: fetchMock as unknown as typeof fetch }),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      tools: unknown[];
    };
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "run",
          description: "Run a command",
          parameters: { type: "object" },
        },
      },
    ]);
    expect(res.toolCalls).toEqual([
      { id: "call_1", name: "run", arguments: '{"cmd":"ls"}' },
    ]);
    expect(res.finishReason).toBe("tool-calls");
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it("maps tool result messages to the tool role", async () => {
    const fetchMock = mockFetch(
      jsonResponse({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }),
    );
    const adapter = createOpenAiCompatibleAdapter();
    await adapter.chat(
      {
        messages: [
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "run", arguments: "{}" }],
          },
          { role: "tool", content: "done", toolCallId: "call_1" },
        ],
      },
      ctx({ fetch: fetchMock as unknown as typeof fetch }),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      messages: Record<string, unknown>[];
    };
    expect(body.messages[0].tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "run", arguments: "{}" } },
    ]);
    expect(body.messages[1]).toEqual({ role: "tool", content: "done", tool_call_id: "call_1" });
  });

  it("classifies HTTP errors as typed ProviderErrors", async () => {
    const adapter = createOpenAiCompatibleAdapter();
    for (const [status, kind, retryable] of [
      [401, "auth", true],
      [429, "rate-limit", true],
      [500, "server", true],
      [400, "bad-request", false],
    ] as const) {
      const fetchMock = mockFetch(new Response("err", { status }));
      try {
        await adapter.chat(request, ctx({ fetch: fetchMock as unknown as typeof fetch }));
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ProviderError);
        const pe = err as ProviderError;
        expect(pe.status).toBe(status);
        expect(pe.kind).toBe(kind);
        expect(pe.retryable).toBe(retryable);
        expect(pe.message).not.toContain("unit-test-key");
      }
    }
  });

  it("wraps fetch rejections as network errors", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const adapter = createOpenAiCompatibleAdapter();
    await expect(
      adapter.chat(request, ctx({ fetch: fetchMock as unknown as typeof fetch })),
    ).rejects.toMatchObject({ kind: "network", retryable: true });
  });

  it("parses SSE streams incrementally, including split chunks and tool calls", async () => {
    const lines = [
      `data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n`,
      `data: {"choices":[{"delta":{"content":"lo"}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"run","arguments":"{\\"a\\":"}}]}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
      `data: [DONE]\n\n`,
    ];
    const full = lines.join("");
    const splitAt = Math.floor(full.length / 2);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(full.slice(0, splitAt)));
        controller.enqueue(encoder.encode(full.slice(splitAt)));
        controller.close();
      },
    });
    const fetchMock = mockFetch(new Response(body, { status: 200 }));
    const adapter = createOpenAiCompatibleAdapter();
    const events: StreamEvent[] = [];
    for await (const ev of adapter.stream!(request, ctx({ fetch: fetchMock as unknown as typeof fetch }))) {
      events.push(ev);
    }
    const bodySent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      stream: boolean;
    };
    expect(bodySent.stream).toBe(true);
    expect(events.filter((e) => e.type === "text-delta")).toEqual([
      { type: "text-delta", text: "Hel" },
      { type: "text-delta", text: "lo" },
    ]);
    expect(events.filter((e) => e.type === "tool-call")).toEqual([
      { type: "tool-call", toolCall: { id: "call_1", name: "run", arguments: '{"a":1}' } },
    ]);
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "tool-calls" });
  });

  it("yields an error event when the stream request fails", async () => {
    const fetchMock = mockFetch(new Response("nope", { status: 429 }));
    const adapter = createOpenAiCompatibleAdapter();
    const events: StreamEvent[] = [];
    for await (const ev of adapter.stream!(request, ctx({ fetch: fetchMock as unknown as typeof fetch }))) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
  });

  it("lists models via GET /models", async () => {
    const fetchMock = mockFetch(jsonResponse({ data: [{ id: "m1" }, { id: "m2" }] }));
    const adapter = createOpenAiCompatibleAdapter();
    const models = await adapter.listModels!(ctx({ fetch: fetchMock as unknown as typeof fetch }));
    expect(models).toEqual(["m1", "m2"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.test/v1/models");
    expect(init?.method).toBe("GET");
  });

  it("testConnection reports ok and failure without exposing the key", async () => {
    const okFetch = mockFetch(jsonResponse({ data: [{ id: "m1" }] }));
    const adapter = createOpenAiCompatibleAdapter();
    const ok = await adapter.testConnection(ctx({ fetch: okFetch as unknown as typeof fetch }));
    expect(ok.ok).toBe(true);
    expect(ok.message).toContain("1 model");

    const badFetch = mockFetch(new Response("denied", { status: 401 }));
    const bad = await adapter.testConnection(ctx({ fetch: badFetch as unknown as typeof fetch }));
    expect(bad.ok).toBe(false);
    expect(bad.message).not.toContain("unit-test-key");
  });
});