import { describe, expect, it, vi } from "vitest";
import {
  ProviderAdapter,
  ProviderConfig,
  ProviderError,
  ProviderRegistryImpl,
  classifyHttpStatus,
  registerBuiltInProviders,
  toProviderError,
} from "../src/providers";

function config(kind: ProviderConfig["kind"], id = "p1"): ProviderConfig {
  return {
    id,
    kind,
    label: id,
    baseUrl: "https://example.test/v1",
    models: ["m1"],
    requiresApiKey: false,
  };
}

describe("ProviderRegistryImpl", () => {
  it("registers built-in adapters and creates them by kind", () => {
    const registry = new ProviderRegistryImpl();
    registerBuiltInProviders(registry);
    expect(registry.list().sort()).toEqual(["anthropic", "gemini", "openai-compatible"]);
    expect(registry.createAdapter(config("openai-compatible")).kind).toBe("openai-compatible");
    expect(registry.createAdapter(config("anthropic")).kind).toBe("anthropic");
    expect(registry.createAdapter(config("gemini")).kind).toBe("gemini");
  });

  it("allows external modules to register additional factories", () => {
    const registry = new ProviderRegistryImpl();
    const fake: ProviderAdapter = {
      kind: "openai-compatible",
      chat: async () => ({ text: "fake", toolCalls: [], finishReason: "stop" }),
      testConnection: async () => ({ ok: true, latencyMs: 0, message: "ok" }),
    };
    const factory = vi.fn(() => fake);
    registry.register("openai-compatible", factory);
    expect(registry.get("openai-compatible")).toBe(factory);
    expect(registry.createAdapter(config("openai-compatible"))).toBe(fake);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("unregisters factories", () => {
    const registry = new ProviderRegistryImpl();
    registerBuiltInProviders(registry);
    expect(registry.unregister("gemini")).toBe(true);
    expect(registry.unregister("gemini")).toBe(false);
    expect(registry.get("gemini")).toBeUndefined();
  });

  it("throws a typed error for unknown kinds", () => {
    const registry = new ProviderRegistryImpl();
    const bad = config("does-not-exist" as ProviderConfig["kind"]);
    expect(() => registry.createAdapter(bad)).toThrowError(ProviderError);
    try {
      registry.createAdapter(bad);
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      const pe = err as ProviderError;
      expect(pe.kind).toBe("config");
      expect(pe.retryable).toBe(false);
      expect(pe.providerId).toBe("p1");
    }
  });
});

describe("error classification", () => {
  it("classifies HTTP statuses", () => {
    expect(classifyHttpStatus(401)).toEqual({ kind: "auth", retryable: true });
    expect(classifyHttpStatus(403)).toEqual({ kind: "auth", retryable: true });
    expect(classifyHttpStatus(429)).toEqual({ kind: "rate-limit", retryable: true });
    expect(classifyHttpStatus(500)).toEqual({ kind: "server", retryable: true });
    expect(classifyHttpStatus(503)).toEqual({ kind: "server", retryable: true });
    expect(classifyHttpStatus(400)).toEqual({ kind: "bad-request", retryable: false });
  });

  it("classifies network and abort errors", () => {
    const network = toProviderError(new TypeError("fetch failed"), "p1");
    expect(network.kind).toBe("network");
    expect(network.retryable).toBe(true);

    const abort = new Error("aborted");
    abort.name = "AbortError";
    const aborted = toProviderError(abort, "p1");
    expect(aborted.kind).toBe("aborted");
    expect(aborted.retryable).toBe(false);

    const existing = new ProviderError({
      message: "x",
      providerId: "p2",
      kind: "server",
      retryable: true,
    });
    expect(toProviderError(existing, "p1")).toBe(existing);
  });
});