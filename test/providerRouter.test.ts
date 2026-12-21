import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatResponse,
  ProviderAdapter,
  ProviderConfig,
  ProviderError,
  ProviderRegistryImpl,
  ProviderRouteError,
  ProviderRouter,
  SecretManager,
  SecretStorageLike,
  registerBuiltInProviders,
} from "../src/providers";

class FakeSecretStorage implements SecretStorageLike {
  private readonly values = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

function makeConfig(id: string): ProviderConfig {
  return {
    id,
    kind: "openai-compatible",
    label: id,
    baseUrl: `https://${id}.test/v1`,
    models: [`${id}-model`],
    requiresApiKey: false,
  };
}

const okResponse: ChatResponse = { text: "ok", toolCalls: [], finishReason: "stop" };

type ChatHandler = ProviderAdapter["chat"];

function makeRouter(handlers: Record<string, ChatHandler>): ProviderRouter {
  const registry = new ProviderRegistryImpl();
  registry.register("openai-compatible", (config): ProviderAdapter => {
    const handler = handlers[config.id];
    return {
      kind: "openai-compatible",
      chat: handler ?? (() => Promise.reject(new Error(`no handler for ${config.id}`))),
      testConnection: async () => ({ ok: true, latencyMs: 1, message: "ok" }),
    };
  });
  const router = new ProviderRouter({
    registry,
    secrets: new SecretManager(new FakeSecretStorage()),
  });
  router.setProviders([makeConfig("p1"), makeConfig("p2")]);
  router.setRoleAssignments([
    {
      role: "coder",
      primary: { providerId: "p1", model: "m1" },
      fallbacks: [{ providerId: "p2", model: "m2" }],
    },
  ]);
  return router;
}

function httpError(status: number): ProviderError {
  const kind = status === 429 ? "rate-limit" : status >= 500 ? "server" : "auth";
  return new ProviderError({
    message: `HTTP ${status}`,
    providerId: "p1",
    kind,
    retryable: true,
    status,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ProviderRouter role resolution", () => {
  it("resolves [primary, ...fallbacks] in order", () => {
    const router = makeRouter({});
    expect(router.resolveForRole("coder")).toEqual([
      { providerId: "p1", model: "m1" },
      { providerId: "p2", model: "m2" },
    ]);
  });

  it("throws for unknown roles", () => {
    const router = makeRouter({});
    expect(() => router.resolveForRole("nope")).toThrow(/No model assignment/);
  });
});

describe("ProviderRouter fallback", () => {
  it("does not fall back on success", async () => {
    const p2 = vi.fn(async () => okResponse);
    const router = makeRouter({ p1: async () => okResponse, p2 });
    const res = await router.chatForRole("coder", { messages: [] });
    expect(res).toBe(okResponse);
    expect(p2).not.toHaveBeenCalled();
    expect(router.lastAttempts).toEqual([{ providerId: "p1", model: "m1", ok: true }]);
  });

  it.each([401, 403, 429, 500, 503])(
    "falls back to the next provider on HTTP %i",
    async (status) => {
      const router = makeRouter({
        p1: async () => {
          throw httpError(status);
        },
        p2: async () => okResponse,
      });
      const res = await router.chatForRole("coder", { messages: [] });
      expect(res).toBe(okResponse);
      expect(router.lastAttempts).toHaveLength(2);
      expect(router.lastAttempts[0].ok).toBe(false);
      expect(router.lastAttempts[0].status).toBe(status);
      expect(router.lastAttempts[1]).toEqual({ providerId: "p2", model: "m2", ok: true });
    },
  );

  it("falls back on network errors", async () => {
    const router = makeRouter({
      p1: async () => {
        throw new TypeError("fetch failed");
      },
      p2: async () => okResponse,
    });
    const res = await router.chatForRole("coder", { messages: [] });
    expect(res).toBe(okResponse);
    expect(router.lastAttempts[0].errorKind).toBe("network");
  });

  it("does not fall back on non-retryable errors", async () => {
    const p2 = vi.fn(async () => okResponse);
    const router = makeRouter({
      p1: async () => {
        throw new ProviderError({
          message: "HTTP 400",
          providerId: "p1",
          kind: "bad-request",
          retryable: false,
          status: 400,
        });
      },
      p2,
    });
    await expect(router.chatForRole("coder", { messages: [] })).rejects.toThrow("HTTP 400");
    expect(p2).not.toHaveBeenCalled();
  });

  it("throws an aggregated error when all providers fail", async () => {
    const router = makeRouter({
      p1: async () => {
        throw httpError(429);
      },
      p2: async () => {
        throw httpError(500);
      },
    });
    try {
      await router.chatForRole("coder", { messages: [] });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderRouteError);
      const route = err as ProviderRouteError;
      expect(route.attempts).toHaveLength(2);
      expect(route.attempts[0].errorKind).toBe("rate-limit");
      expect(route.attempts[1].errorKind).toBe("server");
      expect(route.message).toContain('role "coder"');
    }
  });

  it("skips unknown and disabled providers and keeps going", async () => {
    const router = makeRouter({ p2: async () => okResponse });
    router.setRoleAssignments([
      {
        role: "coder",
        primary: { providerId: "missing", model: "m0" },
        fallbacks: [
          { providerId: "p1", model: "m1" },
          { providerId: "p2", model: "m2" },
        ],
      },
    ]);
    router.setProviders([{ ...makeConfig("p1"), enabled: false }, makeConfig("p2")]);
    const res = await router.chatForRole("coder", { messages: [] });
    expect(res).toBe(okResponse);
    expect(router.lastAttempts.map((a) => a.errorKind ?? "ok")).toEqual([
      "config",
      "config",
      "ok",
    ]);
  });

  it("passes the resolved model to the adapter", async () => {
    const p1 = vi.fn<ChatHandler>(async () => okResponse);
    const router = makeRouter({ p1 });
    await router.chatForRole("coder", { messages: [] });
    expect(p1.mock.calls[0][0].model).toBe("m1");
  });

  it("falls back using real adapters and a mocked fetch", async () => {
    const registry = new ProviderRegistryImpl();
    registerBuiltInProviders(registry);
    const router = new ProviderRouter({
      registry,
      secrets: new SecretManager(new FakeSecretStorage()),
    });
    router.setProviders([makeConfig("p1"), makeConfig("p2")]);
    router.setRoleAssignments([
      {
        role: "coder",
        primary: { providerId: "p1", model: "m1" },
        fallbacks: [{ providerId: "p2", model: "m2" }],
      },
    ]);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith("https://p1.test/")) {
        return new Response("rate limited", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "from p2" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await router.chatForRole("coder", { messages: [] });
    expect(res.text).toBe("from p2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://p2.test/v1/chat/completions");
    expect(router.lastAttempts[0].status).toBe(429);
  });
});

describe("ProviderRouter settings loading", () => {
  const providers = [
    {
      id: "openai",
      kind: "openai-compatible",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      models: ["gpt-4o"],
      requiresApiKey: true,
    },
  ];
  const roles = {
    coder: {
      primary: { providerId: "openai", model: "gpt-4o" },
      fallbacks: [{ providerId: "openai", model: "gpt-4o" }],
    },
  };

  function fakeSettings(values: Record<string, unknown>) {
    return {
      get<T>(section: string): T | undefined {
        return values[section] as T | undefined;
      },
    };
  }

  it("loads valid providers and roles", () => {
    const router = makeRouter({});
    router.loadFromSettings(fakeSettings({ providers, roles }));
    expect(router.listProviders()).toHaveLength(1);
    expect(router.resolveForRole("coder")).toHaveLength(2);
  });

  it("rejects invalid provider entries", () => {
    const router = makeRouter({});
    expect(() =>
      router.loadFromSettings(fakeSettings({ providers: [{ id: "x" }] })),
    ).toThrow(/easycode\.providers\[0\]/);
    expect(() =>
      router.loadFromSettings(
        fakeSettings({ providers: [{ ...providers[0], kind: "bogus" }] }),
      ),
    ).toThrow(/kind/);
    expect(() =>
      router.loadFromSettings(fakeSettings({ providers: "not-an-array" })),
    ).toThrow(/must be an array/);
  });

  it("rejects invalid role assignments", () => {
    const router = makeRouter({});
    expect(() =>
      router.loadFromSettings(fakeSettings({ providers, roles: { coder: {} } })),
    ).toThrow(/primary/);
    expect(() =>
      router.loadFromSettings(
        fakeSettings({
          providers,
          roles: { coder: { primary: { providerId: "openai", model: "" } } },
        }),
      ),
    ).toThrow(/model/);
  });
});

describe("ProviderRouter testProvider", () => {
  it("returns ok with latency for a configured provider", async () => {
    const router = makeRouter({});
    const result = await router.testProvider("p1");
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("reports unknown providers without throwing", async () => {
    const router = makeRouter({});
    const result = await router.testProvider("nope");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Unknown provider");
  });
});