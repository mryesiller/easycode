import * as fs from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import { EnvironmentInfo, GitInfo, PackageManager } from "./types";

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export interface EnvironmentDetectorOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  env?: Record<string, string | undefined>;
  runGit?: GitRunner;
}

const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

const LOCKFILE_MANAGERS: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

async function readFileIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function detectPackageManager(workspaceRoot: string): Promise<PackageManager> {
  const pkgRaw = await readFileIfExists(path.join(workspaceRoot, "package.json"));
  if (pkgRaw !== undefined) {
    try {
      const pkg: unknown = JSON.parse(pkgRaw);
      if (typeof pkg === "object" && pkg !== null) {
        const field = (pkg as { packageManager?: unknown }).packageManager;
        if (typeof field === "string") {
          const name = field.split("@")[0];
          if (name === "pnpm" || name === "yarn" || name === "npm" || name === "bun") {
            return name;
          }
        }
      }
    } catch {
      // Malformed package.json: fall through to lockfiles.
    }
  }
  for (const [lockfile, manager] of LOCKFILE_MANAGERS) {
    if (await isFile(path.join(workspaceRoot, lockfile))) return manager;
  }
  return "unknown";
}

async function resolveRefSha(gitDir: string, ref: string): Promise<string | undefined> {
  if (ref.includes("..")) return undefined;
  const dirs = [gitDir];
  const commonRaw = await readFileIfExists(path.join(gitDir, "commondir"));
  if (commonRaw !== undefined) {
    const commonDir = path.resolve(gitDir, commonRaw.trim());
    if (commonDir !== gitDir) dirs.push(commonDir);
  }
  for (const dir of dirs) {
    const loose = (await readFileIfExists(path.join(dir, ref)))?.trim();
    if (loose !== undefined && SHA_RE.test(loose)) return loose;
  }
  for (const dir of dirs) {
    const packed = await readFileIfExists(path.join(dir, "packed-refs"));
    if (packed === undefined) continue;
    for (const line of packed.split("\n")) {
      if (line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && sha !== undefined && SHA_RE.test(sha)) return sha;
    }
  }
  return undefined;
}

async function detectGit(workspaceRoot: string, runGit?: GitRunner): Promise<GitInfo> {
  const dotGit = path.join(workspaceRoot, ".git");
  let gitDir: string | undefined;
  try {
    const stat = await fs.stat(dotGit);
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      // Worktree/submodule: ".git" is a file containing "gitdir: <path>".
      const raw = await fs.readFile(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (match) {
        const resolved = path.resolve(workspaceRoot, match[1].trim());
        if (await isDirectory(resolved)) gitDir = resolved;
      }
    }
  } catch {
    return { isRepo: false };
  }
  if (gitDir === undefined) return { isRepo: false };

  const info: GitInfo = { isRepo: true };
  const head = (await readFileIfExists(path.join(gitDir, "HEAD")))?.trim();
  if (head !== undefined && head !== "") {
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim();
      if (ref.startsWith("refs/heads/")) info.branch = ref.slice("refs/heads/".length);
      info.headSha = await resolveRefSha(gitDir, ref);
    } else if (SHA_RE.test(head)) {
      info.headSha = head;
    }
  }

  if (runGit) {
    try {
      const out = await runGit(["status", "--porcelain"], workspaceRoot);
      info.isDirty = out.trim().length > 0;
    } catch {
      // Leave isDirty undefined when the runner fails.
    }
  }
  return info;
}

export async function detectEnvironment(
  workspaceRoot: string,
  options: EnvironmentDetectorOptions = {},
): Promise<EnvironmentInfo> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const shellRaw = platform === "win32" ? env.ComSpec : env.SHELL;
  return {
    os: platform,
    arch: options.arch ?? process.arch,
    nodeVersion: options.nodeVersion ?? process.version,
    shell: shellRaw ? shellRaw : undefined,
    workspaceRoot,
    packageManager: await detectPackageManager(workspaceRoot),
    git: await detectGit(workspaceRoot, options.runGit),
  };
}