import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ContextProvider,
  ContextRegistryImpl,
  buildProjectContext,
} from "../src/core/context";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-context-"));
  await fs.writeFile(path.join(root, "AGENTS.md"), "rule text", "utf8");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const fixedNow = (): Date => new Date("2026-01-01T00:00:00.000Z");

describe("buildProjectContext", () => {
  it("renders a deterministic prompt with injected now", async () => {
    const first = await buildProjectContext({ workspaceRoot: root, now: fixedNow });
    const second = await buildProjectContext({ workspaceRoot: root, now: fixedNow });
    expect(first.renderedSystemPrompt).toBe(second.renderedSystemPrompt);
    expect(first.collectedAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");

    const prompt = first.renderedSystemPrompt;
    expect(prompt.startsWith("You are easycode, a coding agent working inside VS Code.")).toBe(
      true,
    );
    expect(prompt).toContain("## Environment");
    expect(prompt).toContain("## Project rules");
    expect(prompt).toContain("### AGENTS.md\nrule text");
    expect(first.rules).toHaveLength(1);
    expect(first.extraSections).toEqual([]);
  });

  it("includes contributions from externally registered providers in order", async () => {
    const registry = new ContextRegistryImpl();
    const beta: ContextProvider = {
      id: "beta",
      order: 2,
      collect: () => ({ id: "beta", title: "Beta", content: "beta content" }),
    };
    const alpha: ContextProvider = {
      id: "alpha",
      order: 1,
      collect: async ({ workspaceRoot, environment }) => ({
        id: "alpha",
        title: "Alpha",
        content: `alpha content for ${path.basename(workspaceRoot)} on ${environment.os}`,
      }),
    };
    registry.register(beta);
    registry.register(alpha);

    const ctx = await buildProjectContext({ workspaceRoot: root, registry, now: fixedNow });
    expect(ctx.extraSections.map((s) => s.id)).toEqual(["alpha", "beta"]);
    expect(ctx.renderedSystemPrompt).toContain("## Alpha");
    expect(ctx.renderedSystemPrompt).toContain("## Beta\nbeta content");
    expect(ctx.renderedSystemPrompt.indexOf("## Alpha")).toBeLessThan(
      ctx.renderedSystemPrompt.indexOf("## Beta"),
    );
  });

  it("skips providers returning undefined", async () => {
    const registry = new ContextRegistryImpl();
    registry.register({ id: "empty", collect: () => undefined });
    const ctx = await buildProjectContext({ workspaceRoot: root, registry, now: fixedNow });
    expect(ctx.extraSections).toEqual([]);
  });

  it("notes a failing provider without breaking the build", async () => {
    const registry = new ContextRegistryImpl();
    registry.register({
      id: "bad",
      order: 1,
      collect: () => {
        throw new Error("boom");
      },
    });
    registry.register({
      id: "good",
      order: 2,
      collect: () => ({ id: "good", title: "Good", content: "good content" }),
    });

    const ctx = await buildProjectContext({ workspaceRoot: root, registry, now: fixedNow });
    expect(ctx.extraSections.map((s) => s.id)).toEqual(["error:bad", "good"]);
    expect(ctx.renderedSystemPrompt).toContain("good content");
    expect(ctx.renderedSystemPrompt).toContain("boom");
  });
});

describe("ContextRegistryImpl", () => {
  it("sorts by order then id and replaces duplicate ids", () => {
    const registry = new ContextRegistryImpl();
    const make = (id: string, order?: number): ContextProvider => ({
      id,
      order,
      collect: () => ({ id, title: id, content: id }),
    });
    registry.register(make("z", 1));
    registry.register(make("b"));
    registry.register(make("a"));
    registry.register(make("m", 1));
    expect(registry.list().map((p) => p.id)).toEqual(["a", "b", "m", "z"]);

    const replacement = make("a", 5);
    registry.register(replacement);
    expect(registry.list().map((p) => p.id)).toEqual(["b", "m", "z", "a"]);
    expect(registry.list()[3]).toBe(replacement);
  });

  it("unregisters providers and rejects empty ids", () => {
    const registry = new ContextRegistryImpl();
    registry.register({ id: "x", collect: () => undefined });
    expect(registry.unregister("x")).toBe(true);
    expect(registry.unregister("x")).toBe(false);
    expect(registry.list()).toEqual([]);
    expect(() => registry.register({ id: "", collect: () => undefined })).toThrowError();
  });
});