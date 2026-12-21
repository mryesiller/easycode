import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectEnvironment } from "../src/core/context";

const SHA = "0123456789abcdef0123456789abcdef01234567";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-env-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(base: string, rel: string, content: string): Promise<void> {
  const abs = path.join(base, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, "utf8");
}

async function makeGitDir(base: string, head: string): Promise<string> {
  const gitDir = path.join(base, ".git");
  await fs.mkdir(gitDir, { recursive: true });
  await fs.writeFile(path.join(gitDir, "HEAD"), head, "utf8");
  return gitDir;
}

describe("detectEnvironment package manager", () => {
  it.each([
    ["pnpm@9.1.0", "pnpm"],
    ["yarn@4.1.0", "yarn"],
    ["npm@10.2.0", "npm"],
    ["bun@1.1.0", "bun"],
  ])("prefers packageManager field %s", async (field, expected) => {
    await write(root, "package.json", JSON.stringify({ packageManager: field }));
    const env = await detectEnvironment(root);
    expect(env.packageManager).toBe(expected);
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ])("detects %s lockfile", async (lockfile, expected) => {
    await write(root, lockfile, "");
    const env = await detectEnvironment(root);
    expect(env.packageManager).toBe(expected);
  });

  it("prefers the packageManager field over lockfiles", async () => {
    await write(root, "package.json", JSON.stringify({ packageManager: "pnpm@9.0.0" }));
    await write(root, "yarn.lock", "");
    const env = await detectEnvironment(root);
    expect(env.packageManager).toBe("pnpm");
  });

  it("returns unknown without package.json or lockfiles", async () => {
    const env = await detectEnvironment(root);
    expect(env.packageManager).toBe("unknown");
  });

  it("survives malformed package.json", async () => {
    await write(root, "package.json", "{not json");
    await write(root, "yarn.lock", "");
    const env = await detectEnvironment(root);
    expect(env.packageManager).toBe("yarn");
  });
});

describe("detectEnvironment git", () => {
  it("reads branch and sha from a normal .git directory", async () => {
    const gitDir = await makeGitDir(root, "ref: refs/heads/main\n");
    await write(gitDir, "refs/heads/main", `${SHA}\n`);
    const env = await detectEnvironment(root);
    expect(env.git).toEqual({ isRepo: true, branch: "main", headSha: SHA });
    expect(env.git.isDirty).toBeUndefined();
  });

  it("resolves a worktree .git file with relative gitdir and commondir", async () => {
    const ws = path.join(root, "ws");
    const wtGit = path.join(root, "wt-git");
    const common = path.join(root, "common");
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(wtGit, { recursive: true });
    await write(ws, ".git", "gitdir: ../wt-git\n");
    await write(wtGit, "HEAD", "ref: refs/heads/feature\n");
    await write(wtGit, "commondir", "../common\n");
    await write(common, "refs/heads/feature", `${SHA}\n`);

    const env = await detectEnvironment(ws);
    expect(env.git.isRepo).toBe(true);
    expect(env.git.branch).toBe("feature");
    expect(env.git.headSha).toBe(SHA);
  });

  it("falls back to packed-refs when no loose ref exists", async () => {
    const gitDir = await makeGitDir(root, "ref: refs/heads/main\n");
    await write(
      gitDir,
      "packed-refs",
      `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/main\n`,
    );
    const env = await detectEnvironment(root);
    expect(env.git.branch).toBe("main");
    expect(env.git.headSha).toBe(SHA);
  });

  it("handles detached HEAD", async () => {
    await makeGitDir(root, `${SHA}\n`);
    const env = await detectEnvironment(root);
    expect(env.git.isRepo).toBe(true);
    expect(env.git.branch).toBeUndefined();
    expect(env.git.headSha).toBe(SHA);
  });

  it("handles an unborn branch", async () => {
    await makeGitDir(root, "ref: refs/heads/main\n");
    const env = await detectEnvironment(root);
    expect(env.git.isRepo).toBe(true);
    expect(env.git.branch).toBe("main");
    expect(env.git.headSha).toBeUndefined();
  });

  it("reports non-git directories", async () => {
    const env = await detectEnvironment(root);
    expect(env.git).toEqual({ isRepo: false });
  });

  it("never throws on malformed .git files", async () => {
    await write(root, ".git", "garbage without gitdir");
    expect((await detectEnvironment(root)).git).toEqual({ isRepo: false });

    await write(root, ".git", "gitdir: ./does-not-exist\n");
    expect((await detectEnvironment(root)).git).toEqual({ isRepo: false });
  });

  it("uses an injected runGit runner for isDirty", async () => {
    await makeGitDir(root, "ref: refs/heads/main\n");
    const runGit = vi.fn(async () => " M src/a.ts\n");
    const dirty = await detectEnvironment(root, { runGit });
    expect(dirty.git.isDirty).toBe(true);
    expect(runGit).toHaveBeenCalledWith(["status", "--porcelain"], root);

    const clean = await detectEnvironment(root, { runGit: async () => "" });
    expect(clean.git.isDirty).toBe(false);
  });
});

describe("detectEnvironment options", () => {
  it("uses injected platform, arch, node version and SHELL", async () => {
    const env = await detectEnvironment(root, {
      platform: "linux",
      arch: "x64",
      nodeVersion: "v20.0.0",
      env: { SHELL: "/bin/zsh" },
    });
    expect(env.os).toBe("linux");
    expect(env.arch).toBe("x64");
    expect(env.nodeVersion).toBe("v20.0.0");
    expect(env.shell).toBe("/bin/zsh");
    expect(env.workspaceRoot).toBe(root);
  });

  it("uses ComSpec on Windows", async () => {
    const env = await detectEnvironment(root, {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", SHELL: "/bin/zsh" },
    });
    expect(env.shell).toBe("C:\\Windows\\system32\\cmd.exe");
  });
});