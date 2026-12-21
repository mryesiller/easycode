import { describe, expect, it } from "vitest";
import { AgentTool, ToolRegistryImpl } from "../src/core/agent";

function tool(name: string): AgentTool {
  return {
    name,
    description: `tool ${name}`,
    inputSchema: { type: "object" },
    async execute() {
      return { output: name };
    },
  };
}

describe("ToolRegistryImpl", () => {
  it("registers, gets, has and lists tools", () => {
    const registry = new ToolRegistryImpl();
    const a = tool("alpha");
    const b = tool("beta");
    registry.register(a);
    registry.register(b);
    expect(registry.get("alpha")).toBe(a);
    expect(registry.has("beta")).toBe(true);
    expect(registry.has("missing")).toBe(false);
    expect(registry.get("missing")).toBeUndefined();
    expect(registry.list()).toEqual([a, b]);
  });

  it("throws on duplicate names unless replace is requested", () => {
    const registry = new ToolRegistryImpl();
    const first = tool("dup");
    const second = tool("dup");
    registry.register(first);
    expect(() => registry.register(second)).toThrowError(/already registered/);
    expect(registry.get("dup")).toBe(first);
    registry.register(second, { replace: true });
    expect(registry.get("dup")).toBe(second);
  });

  it("rejects empty tool names", () => {
    const registry = new ToolRegistryImpl();
    expect(() => registry.register(tool(""))).toThrowError(/non-empty/);
  });

  it("unregisters tools", () => {
    const registry = new ToolRegistryImpl();
    registry.register(tool("gone"));
    expect(registry.unregister("gone")).toBe(true);
    expect(registry.unregister("gone")).toBe(false);
    expect(registry.has("gone")).toBe(false);
  });

  it("lets external modules register and unregister without touching core", () => {
    const registry = new ToolRegistryImpl();
    const external = tool("external-module-tool");
    registry.register(external);
    expect(registry.list().map((t) => t.name)).toContain("external-module-tool");
    registry.unregister("external-module-tool");
    expect(registry.list()).toHaveLength(0);
  });
});