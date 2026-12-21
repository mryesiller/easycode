import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RuleDocument, RuleScope } from "./types";

export interface RulesLoaderOptions {
  maxFileChars?: number;
  maxTotalChars?: number;
  extraRulePaths?: string[];
}

const DEFAULT_MAX_FILE_CHARS = 20000;
const DEFAULT_MAX_TOTAL_CHARS = 60000;

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export async function loadRules(
  workspaceRoot: string,
  options: RulesLoaderOptions = {},
): Promise<RuleDocument[]> {
  const maxFileChars = options.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;

  let realRoot: string;
  try {
    realRoot = await fs.realpath(workspaceRoot);
  } catch {
    return [];
  }

  const rules: RuleDocument[] = [];
  let totalChars = 0;

  const addFile = async (candidatePath: string, scope: RuleScope): Promise<void> => {
    if (totalChars >= maxTotalChars) return;
    let realPath: string;
    try {
      realPath = await fs.realpath(candidatePath);
    } catch {
      return;
    }
    // Symlink escape guard: never read files outside the real workspace root.
    if (!isInside(realRoot, realPath)) return;
    let raw: string;
    try {
      if (!(await fs.stat(realPath)).isFile()) return;
      raw = await fs.readFile(realPath, "utf8");
    } catch {
      return;
    }

    let content = normalizeLineEndings(raw);
    let truncated = false;
    const limit = Math.min(maxFileChars, maxTotalChars - totalChars);
    if (content.length > limit) {
      const omitted = content.length - limit;
      content =
        content.slice(0, limit) +
        `\n[... truncated by easycode: ${omitted} chars omitted ...]`;
      truncated = true;
      totalChars += limit;
    } else {
      totalChars += content.length;
    }

    const relativePath = path.relative(realRoot, realPath);
    rules.push({
      id: `${scope}:${relativePath}`,
      sourcePath: realPath,
      relativePath,
      scope,
      content,
      order: rules.length,
      truncated,
    });
  };

  await addFile(path.join(realRoot, "AGENTS.md"), "root");

  const rulesDir = path.join(realRoot, ".agents", "rules");
  try {
    const realRulesDir = await fs.realpath(rulesDir);
    if (isInside(realRoot, realRulesDir) && (await fs.stat(realRulesDir)).isDirectory()) {
      const names = (await fs.readdir(realRulesDir))
        .filter((name) => name.endsWith(".md") && !name.startsWith("."))
        .sort();
      for (const name of names) {
        await addFile(path.join(realRulesDir, name), "agents-rules");
      }
    }
  } catch {
    // Missing or unreadable rules directory is fine.
  }

  for (const extra of options.extraRulePaths ?? []) {
    await addFile(path.resolve(realRoot, extra), "custom");
  }

  return rules;
}