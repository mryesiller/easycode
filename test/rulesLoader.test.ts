import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRules } from "../src/core/context";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-rules-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, "utf8");
}

describe("loadRules", () => {
  it("loads AGENTS.md then sorted .agents/rules/*.md, ignoring non-md and dotfiles", async () => {
    await write("AGENTS.md", "root rules\r\nsecond line\r\n");
    await write(".agents/rules/b.md", "B");
    await write(".agents/rules/a.md", "A");
    await write(".agents/rules/notes.txt", "not markdown");
    await write(".agents/rules/.hidden.md", "hidden");

    const rules = await loadRules(root);
    expect(rules.map((r) => r.relativePath)).toEqual([
      "AGENTS.md",
      path.join(".agents", "rules", "a.md"),
      path.join(".agents", "rules", "b.md"),
    ]);
    expect(rules.map((r) => r.scope)).toEqual(["root", "agents-rules", "agents-rules"]);
    expect(rules.map((r) => r.order)).toEqual([0, 1, 2]);
    expect(rules[0].content).toBe("root rules\nsecond line\n");
    expect(rules[0].truncated).toBe(false);
  });

  it("returns an empty list when no rule files exist", async () => {
    expect(await loadRules(root)).toEqual([]);
  });

  it("truncates a single file at maxFileChars with a clear marker", async () => {
    await write("AGENTS.md", "x".repeat(50));
    const rules = await loadRules(root, { maxFileChars: 10 });
    expect(rules).toHaveLength(1);
    expect(rules[0].truncated).toBe(true);
    expect(rules[0].content.startsWith("x".repeat(10))).toBe(true);
    expect(rules[0].content).toContain("[... truncated by easycode: 40 chars omitted ...]");
  });

  it("truncates at the remaining total budget and stops adding files", async () => {
    await write("AGENTS.md", "a".repeat(30));
    await write(".agents/rules/a.md", "b".repeat(20));
    const rules = await loadRules(root, { maxFileChars: 100, maxTotalChars: 25 });
    expect(rules).toHaveLength(1);
    expect(rules[0].truncated).toBe(true);
    expect(rules[0].content).toContain("[... truncated by easycode: 5 chars omitted ...]");
  });

  it("skips later files once the total budget is exactly exhausted", async () => {
    await write("AGENTS.md", "a".repeat(10));
    await write(".agents/rules/a.md", "b".repeat(10));
    const rules = await loadRules(root, { maxTotalChars: 10 });
    expect(rules).toHaveLength(1);
    expect(rules[0].truncated).toBe(false);
  });

  it("loads extra rule paths as custom scope", async () => {
    await write("custom/extra.md", "extra rules");
    const rules = await loadRules(root, { extraRulePaths: ["custom/extra.md"] });
    expect(rules).toHaveLength(1);
    expect(rules[0].scope).toBe("custom");
    expect(rules[0].content).toBe("extra rules");
  });

  it("skips symlinks that escape the workspace root", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-outside-"));
    try {
      await fs.writeFile(path.join(outside, "secret.md"), "secret", "utf8");
      await fs.mkdir(path.join(root, ".agents"), { recursive: true });
      try {
        await fs.symlink(path.join(outside, "secret.md"), path.join(root, "AGENTS.md"));
        await fs.symlink(outside, path.join(root, ".agents", "rules"));
      } catch {
        return; // Symlink creation not permitted on this platform.
      }
      const rules = await loadRules(root, {
        extraRulePaths: [path.join(outside, "secret.md")],
      });
      expect(rules).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});