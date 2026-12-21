import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentTool, ToolExecutionResult, ToolRegistry } from "./types";

const MAX_FILE_CHARS = 20000;
const MAX_LIST_ENTRIES = 500;

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function isForbiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".git" ||
    lower === "id_rsa" ||
    lower === "id_ed25519" ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolError(message: string): ToolExecutionResult {
  return { output: message, isError: true };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class PathGuardError extends Error {}

async function resolveGuardedPath(
  rawPath: string,
  workspaceRoot: string,
  forWrite: boolean,
): Promise<string> {
  if (rawPath.length === 0) throw new PathGuardError("Path must be a non-empty string");
  const segments = rawPath.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  if (segments.includes("..")) {
    throw new PathGuardError('Path must not contain ".."');
  }
  const realRoot = await fs.realpath(workspaceRoot);
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(realRoot, rawPath);
  if (!isInside(realRoot, candidate)) {
    throw new PathGuardError("Path is outside the workspace");
  }
  for (const segment of path.relative(realRoot, candidate).split(path.sep)) {
    if (isForbiddenName(segment)) {
      throw new PathGuardError(`Access to "${segment}" is not allowed`);
    }
  }

  if (forWrite) {
    // The target may not exist yet: guard the realpath of the nearest existing ancestor.
    let ancestor = candidate;
    for (;;) {
      try {
        await fs.stat(ancestor);
        break;
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }
    const realAncestor = await fs.realpath(ancestor);
    if (!isInside(realRoot, realAncestor)) {
      throw new PathGuardError("Path escapes the workspace via a symlink");
    }
    try {
      const realTarget = await fs.realpath(candidate);
      if (!isInside(realRoot, realTarget)) {
        throw new PathGuardError("Path escapes the workspace via a symlink");
      }
    } catch (err) {
      if (err instanceof PathGuardError) throw err;
      // Target does not exist yet; the ancestor check above is sufficient.
    }
  } else {
    let realPath: string;
    try {
      realPath = await fs.realpath(candidate);
    } catch {
      throw new PathGuardError(`Path not found: ${rawPath}`);
    }
    if (!isInside(realRoot, realPath)) {
      throw new PathGuardError("Path escapes the workspace via a symlink");
    }
  }
  return candidate;
}

function readFileTool(): AgentTool {
  return {
    name: "read_file",
    description:
      "Read a UTF-8 text file inside the workspace. Output is truncated at 20000 characters.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      if (!isRecord(input) || typeof input.path !== "string") {
        return toolError("read_file expects { path: string }");
      }
      try {
        const absPath = await resolveGuardedPath(input.path, ctx.workspaceRoot, false);
        if (!(await fs.stat(absPath)).isFile()) {
          return toolError(`Not a file: ${input.path}`);
        }
        const raw = await fs.readFile(absPath, "utf8");
        if (raw.length > MAX_FILE_CHARS) {
          const omitted = raw.length - MAX_FILE_CHARS;
          return {
            output:
              raw.slice(0, MAX_FILE_CHARS) +
              `\n[... truncated by easycode: ${omitted} chars omitted ...]`,
            metadata: { truncated: true },
          };
        }
        return { output: raw };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  };
}

function listFilesTool(): AgentTool {
  return {
    name: "list_files",
    description:
      "List directory entries inside the workspace with their type (file/dir). Skips node_modules and .git; capped at 500 entries.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: 'Directory path relative to the workspace root. Defaults to ".".',
        },
      },
      additionalProperties: false,
    },
    async execute(input, ctx) {
      if (input !== undefined && !isRecord(input)) {
        return toolError("list_files expects { path?: string }");
      }
      const rawPath = input?.path;
      if (rawPath !== undefined && typeof rawPath !== "string") {
        return toolError("list_files expects { path?: string }");
      }
      try {
        const absPath = await resolveGuardedPath(rawPath ?? ".", ctx.workspaceRoot, false);
        if (!(await fs.stat(absPath)).isDirectory()) {
          return toolError(`Not a directory: ${rawPath ?? "."}`);
        }
        const entries = (await fs.readdir(absPath, { withFileTypes: true }))
          .filter((e) => e.name !== "node_modules" && e.name !== ".git")
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const lines = entries
          .slice(0, MAX_LIST_ENTRIES)
          .map((e) => `${e.isDirectory() ? "dir" : "file"} ${e.name}`);
        if (entries.length > MAX_LIST_ENTRIES) {
          lines.push(
            `[... truncated by easycode: ${entries.length - MAX_LIST_ENTRIES} entries omitted ...]`,
          );
        }
        return { output: lines.length > 0 ? lines.join("\n") : "(empty directory)" };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  };
}

function writeFileTool(): AgentTool {
  return {
    name: "write_file",
    description:
      "Write a UTF-8 text file inside the workspace, creating parent directories as needed. Requires user approval.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        content: { type: "string", description: "Full file content to write." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    requiresApproval: true,
    async execute(input, ctx) {
      if (!isRecord(input) || typeof input.path !== "string" || typeof input.content !== "string") {
        return toolError("write_file expects { path: string, content: string }");
      }
      try {
        const absPath = await resolveGuardedPath(input.path, ctx.workspaceRoot, true);
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        await fs.writeFile(absPath, input.content, "utf8");
        const realRoot = await fs.realpath(ctx.workspaceRoot);
        return {
          output: `Wrote ${input.content.length} chars to ${path.relative(realRoot, absPath)}`,
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  };
}

export function createBuiltInTools(): AgentTool[] {
  return [readFileTool(), listFilesTool(), writeFileTool()];
}

export function registerBuiltInTools(registry: ToolRegistry): void {
  for (const tool of createBuiltInTools()) {
    registry.register(tool);
  }
}