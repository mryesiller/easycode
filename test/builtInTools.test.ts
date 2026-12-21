import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTool, ToolExecutionResult, createBuiltInTools } from "../src/core/agent";

let root: string;
let outside: string;
let symlinksAvailable = true;
const tools = new Map<string, AgentTool>();

function tool(name: string): AgentTool {
  const found = tools.get(name);
  if (!found) throw new Error(`missing built-in tool ${name}`);
  return found;
}

function exec(name: string, input: unknown): Promise<ToolExecutionResult> {
  return tool(name).execute(input, { workspaceRoot: root });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-tools-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-tools-outside-"));
  await fs.writeFile(path.join(root, "hello.txt"), "hello world", "utf8");
  await fs.mkdir(path.join(root, "sub"));
  await fs.writeFile(path.join(root, "sub", "nested.txt"), "nested", "utf8");
  await fs.writeFile(path.join(root, ".env"), "SECRET=value", "utf8");
  await fs.writeFile(path.join(root, ".env.local"), "SECRET=value", "utf8");
  await fs.mkdir(path.join(root, ".git"));
  await fs.writeFile(path.join(root, ".git", "config"), "[core]", "utf8");
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "node_modules", "pkg.js"), "", "utf8");
  await fs.mkdir(path.join(root, "keys"));
  await fs.writeFile(path.join(root, "keys", "server.pem"), "pem", "utf8");
  await fs.writeFile(path.join(root, "keys", "private.key"), "key", "utf8");
  await fs.writeFile(path.join(root, "id_rsa"), "rsa", "utf8");
  await fs.writeFile(path.join(root, "id_ed25519"), "ed", "utf8");
  await fs.writeFile(path.join(outside, "secret.txt"), "outside secret", "utf8");
  try {
    await fs.symlink(outside, path.join(root, "escape"));
    symlinksAvailable = true;
  } catch {
    symlinksAvailable = false;
  }
  for (const t of createBuiltInTools()) tools.set(t.name, t);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("built-in tool set", () => {
  it("exposes read_file, list_files and write_file", () => {
    expect(createBuiltInTools().map((t) => t.name).sort()).toEqual([
      "list_files",
      "read_file",
      "write_file",
    ]);
  });

  it("marks write_file as requiring approval", () => {
    expect(tool("write_file").requiresApproval).toBe(true);
    expect(tool("read_file").requiresApproval).not.toBe(true);
    expect(tool("list_files").requiresApproval).not.toBe(true);
  });
});

describe("read_file", () => {
  it("reads a file relative to the workspace root", async () => {
    const result = await exec("read_file", { path: "hello.txt" });
    expect(result.isError).not.toBe(true);
    expect(result.output).toBe("hello world");
  });

  it("truncates long files with a marker", async () => {
    await fs.writeFile(path.join(root, "big.txt"), "x".repeat(25000), "utf8");
    const result = await exec("read_file", { path: "big.txt" });
    expect(result.output.startsWith("x".repeat(100))).toBe(true);
    expect(result.output).toContain("truncated by easycode");
    expect(result.output).toContain("5000 chars omitted");
    expect(result.output.length).toBeLessThan(25000);
    expect(result.metadata?.truncated).toBe(true);
  });

  it("blocks .. traversal", async () => {
    const result = await exec("read_file", { path: "../secret.txt" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("..");
  });

  it("blocks absolute paths outside the workspace", async () => {
    const result = await exec("read_file", { path: path.join(outside, "secret.txt") });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside the workspace");
  });

  it("blocks symlink escapes", async () => {
    if (!symlinksAvailable) return;
    const result = await exec("read_file", { path: "escape/secret.txt" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("symlink");
  });

  it("blocks .env files case-insensitively", async () => {
    for (const p of [".env", ".env.local", ".ENV", ".Env.Production"]) {
      const result = await exec("read_file", { path: p });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("not allowed");
    }
  });

  it("blocks .git contents", async () => {
    const result = await exec("read_file", { path: ".git/config" });
    expect(result.isError).toBe(true);
  });

  it("blocks key material", async () => {
    for (const p of ["keys/server.pem", "keys/private.key", "id_rsa", "id_ed25519"]) {
      const result = await exec("read_file", { path: p });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("not allowed");
    }
  });

  it("returns an error result for invalid input shapes", async () => {
    for (const input of [undefined, null, {}, { path: 42 }, "hello.txt"]) {
      const result = await exec("read_file", input);
      expect(result.isError).toBe(true);
    }
  });

  it("returns an error result for missing files", async () => {
    const result = await exec("read_file", { path: "nope.txt" });
    expect(result.isError).toBe(true);
  });
});

describe("list_files", () => {
  it("lists entries with type and skips node_modules and .git", async () => {
    const result = await exec("list_files", {});
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("file hello.txt");
    expect(result.output).toContain("dir sub");
    expect(result.output).not.toContain("node_modules");
    expect(result.output).not.toContain(".git");
  });

  it("defaults to the workspace root and lists subdirectories", async () => {
    const result = await exec("list_files", undefined);
    expect(result.output).toContain("file hello.txt");
    const sub = await exec("list_files", { path: "sub" });
    expect(sub.output).toBe("file nested.txt");
  });

  it("caps entries at 500", async () => {
    const many = path.join(root, "many");
    await fs.mkdir(many);
    await Promise.all(
      Array.from({ length: 505 }, (_, i) =>
        fs.writeFile(path.join(many, `f${String(i).padStart(4, "0")}.txt`), "", "utf8"),
      ),
    );
    const result = await exec("list_files", { path: "many" });
    const lines = result.output.split("\n");
    expect(lines).toHaveLength(501);
    expect(lines[500]).toContain("5 entries omitted");
  });

  it("blocks listing .git and traversal", async () => {
    expect((await exec("list_files", { path: ".git" })).isError).toBe(true);
    expect((await exec("list_files", { path: ".." })).isError).toBe(true);
  });

  it("returns an error result for invalid input shapes", async () => {
    for (const input of [{ path: 3 }, "sub"]) {
      const result = await exec("list_files", input);
      expect(result.isError).toBe(true);
    }
  });
});

describe("write_file", () => {
  it("writes a file and creates parent directories inside the root", async () => {
    const result = await exec("write_file", {
      path: "deep/new/dir/file.txt",
      content: "written",
    });
    expect(result.isError).not.toBe(true);
    expect(await fs.readFile(path.join(root, "deep/new/dir/file.txt"), "utf8")).toBe("written");
  });

  it("blocks .. traversal", async () => {
    const result = await exec("write_file", { path: "../evil.txt", content: "x" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("..");
  });

  it("blocks absolute paths outside the workspace", async () => {
    const target = path.join(outside, "evil.txt");
    const result = await exec("write_file", { path: target, content: "x" });
    expect(result.isError).toBe(true);
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it("blocks writes through symlinked directories", async () => {
    if (!symlinksAvailable) return;
    const result = await exec("write_file", { path: "escape/evil.txt", content: "x" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("symlink");
    await expect(fs.stat(path.join(outside, "evil.txt"))).rejects.toThrow();
  });

  it("blocks writes to .env and key material", async () => {
    for (const p of [".env", ".env.local", "keys/new.pem", "id_rsa"]) {
      const result = await exec("write_file", { path: p, content: "x" });
      expect(result.isError).toBe(true);
    }
  });

  it("returns an error result for invalid input shapes", async () => {
    for (const input of [undefined, {}, { path: "a.txt" }, { path: "a.txt", content: 5 }]) {
      const result = await exec("write_file", input);
      expect(result.isError).toBe(true);
    }
  });
});