import { describe, expect, it, vi } from "vitest";
import {
  AdapterContext,
  ChatRequest,
  ProviderConfig,
  createGeminiAdapter,
} from "../src/providers";

const config: ProviderConfig = {
  id: "gm",
  kind: "gemini",
  label: "Gemini",
  baseUrl: "https://generativelanguage.googleapis.com/",
  models: ["gemini-test"],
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
  temperature: 0.5,
  maxTokens: 128,
};

describe("gemini adapter", () => {
  it("posts to :generateContent with the key in a header, never in the URL", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        candidates: [
          {
            content: { parts: [{ text: "hello" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 },
      }),
    );
    const adapter = createGeminiAdapter();
    const res = await adapter.chat(request, ctx(fetchMock));
    expect(res.text).toBe("hello");
    expect(res.finishReason).toBe("stop");
    expect(res.usage).toEqual({ inputTokens: 2, outputTokens: 3 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent",
    );
    expect(url).not.toContain("unit-test-key");
    expect(url).not.toContain("key=");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("unit-test-key");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.systemInstruction).toEqual({ parts: [{ text: "system prompt" }] });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
    expect(body.generationConfig).toEqual({ temperature: 0.5, maxOutputTokens: 128 });
  });

  it("maps tools to functionDeclarations and parses functionCall parts", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "run", args: { cmd: "ls" } } }],
            },
            finishReason: "STOP",
          },
        ],
      }),
    );
    const adapter = createGeminiAdapter();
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
      {
        functionDeclarations: [
          { name: "run", description: "Run", parameters: { type: "object" } },
        ],
      },
    ]);
    expect(res.toolCalls).toEqual([
      { id: "call_0", name: "run", arguments: '{"cmd":"ls"}' },
    ]);
    expect(res.finishReason).toBe("tool-calls");
  });

  it("maps assistant tool calls and tool results to Gemini parts", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    );
    const adapter = createGeminiAdapter();
    await adapter.chat(
      {
        messages: [
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "c1", name: "run", arguments: '{"cmd":"ls"}' }],
          },
          { role: "tool", content: '{"out":"files"}', toolCallId: "c1", name: "run" },
        ],
      },
      ctx(fetchMock),
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as {
      contents: Record<string, unknown>[];
    };
    expect(body.contents[0]).toEqual({
      role: "model",
      parts: [{ functionCall: { name: "run", args: { cmd: "ls" } } }],
    });
    expect(body.contents[1]).toEqual({
      role: "user",
      parts: [{ functionResponse: { name: "run", response: { out: "files" } } }],
    });
  });

  it("lists models via GET /v1beta/models and strips the models/ prefix", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ models: [{ name: "models/gemini-test" }] }),
    );
    const adapter = createGeminiAdapter();
    const models = await adapter.listModels!(ctx(fetchMock));
    expect(models).toEqual(["gemini-test"]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(url).not.toContain("unit-test-key");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("unit-test-key");
  });
});