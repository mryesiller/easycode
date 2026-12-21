import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ModelRef, RoleModelAssignment } from "../../providers/types";
import { AgentProfile, DEFAULT_MAX_CONVERSATION_HOPS, TeamConfig } from "./types";

export interface TeamLoadResult {
  team: TeamConfig;
  source: "file" | "default";
  warnings: string[];
}

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const RESERVED_IDS = new Set(["user", "broadcast"]);
const SECRET_KEY_RE = /api[-_]?key|secret|token|password|authorization/i;
// Budget fields are schema, not credentials, even though they match /token/i.
const SECRET_KEY_EXCEPTIONS = new Set(["maxtokens", "totaltokens"]);

const KNOWN_TEAM_KEYS = new Set(["version", "defaultAgentId", "maxConversationHops", "agents"]);
const KNOWN_AGENT_KEYS = new Set([
  "id",
  "name",
  "role",
  "systemPrompt",
  "model",
  "fallbacks",
  "allowedTools",
  "maxHops",
  "maxTokens",
  "enabled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && (err as { code?: string }).code === "ENOENT";
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function fail(filePath: string, detail: string): never {
  throw new Error(`Invalid team file ${filePath}: ${detail}`);
}

function assertNoSecrets(value: unknown, filePath: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecrets(item, filePath);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (!SECRET_KEY_EXCEPTIONS.has(key.toLowerCase()) && SECRET_KEY_RE.test(key)) {
      throw new Error(
        `Secret-like field "${key}" found in ${filePath}. ` +
          "API keys and tokens belong in VS Code SecretStorage, never in agents.json.",
      );
    }
    assertNoSecrets(child, filePath);
  }
}

function requireString(value: unknown, where: string, filePath: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(filePath, `${where} must be a non-empty string`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, where: string, filePath: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    fail(filePath, `${where} must be a positive integer`);
  }
  return value;
}

function parseModelRef(value: unknown, where: string, filePath: string): ModelRef {
  if (!isRecord(value)) fail(filePath, `${where} must be an object with providerId and model`);
  return {
    providerId: requireString(value.providerId, `${where}.providerId`, filePath),
    model: requireString(value.model, `${where}.model`, filePath),
  };
}

function parseAgent(raw: unknown, index: number, filePath: string, warnings: string[]): AgentProfile {
  const where = `agents[${index}]`;
  if (!isRecord(raw)) fail(filePath, `${where} must be an object`);

  const id = requireString(raw.id, `${where}.id`, filePath);
  if (!AGENT_ID_RE.test(id)) {
    fail(filePath, `${where}.id "${id}" must match ${AGENT_ID_RE} (letters, digits, _ and -)`);
  }
  if (RESERVED_IDS.has(id.toLowerCase())) {
    fail(filePath, `${where}.id "${id}" is reserved`);
  }

  const agent: AgentProfile = {
    id,
    name: requireString(raw.name, `${where}.name`, filePath),
    role: requireString(raw.role, `${where}.role`, filePath),
    systemPrompt: requireString(raw.systemPrompt, `${where}.systemPrompt`, filePath),
  };

  if (raw.model !== undefined) agent.model = parseModelRef(raw.model, `${where}.model`, filePath);
  if (raw.fallbacks !== undefined) {
    if (!Array.isArray(raw.fallbacks)) fail(filePath, `${where}.fallbacks must be an array`);
    agent.fallbacks = raw.fallbacks.map((ref: unknown, i: number) =>
      parseModelRef(ref, `${where}.fallbacks[${i}]`, filePath),
    );
  }
  if (raw.allowedTools !== undefined) {
    if (!Array.isArray(raw.allowedTools)) fail(filePath, `${where}.allowedTools must be an array`);
    agent.allowedTools = raw.allowedTools.map((tool: unknown, i: number) =>
      requireString(tool, `${where}.allowedTools[${i}]`, filePath),
    );
  }
  const maxHops = optionalPositiveInt(raw.maxHops, `${where}.maxHops`, filePath);
  if (maxHops !== undefined) agent.maxHops = maxHops;
  const maxTokens = optionalPositiveInt(raw.maxTokens, `${where}.maxTokens`, filePath);
  if (maxTokens !== undefined) agent.maxTokens = maxTokens;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") fail(filePath, `${where}.enabled must be a boolean`);
    agent.enabled = raw.enabled;
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_AGENT_KEYS.has(key)) warnings.push(`${where}: unknown field "${key}" ignored`);
  }
  return agent;
}

function parseTeam(parsed: unknown, filePath: string): { team: TeamConfig; warnings: string[] } {
  if (!isRecord(parsed)) fail(filePath, "root must be a JSON object");
  if (parsed.version !== 1) fail(filePath, "version must be 1");
  if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
    fail(filePath, "agents must be a non-empty array");
  }

  const warnings: string[] = [];
  const agents = parsed.agents.map((raw: unknown, i: number) => parseAgent(raw, i, filePath, warnings));

  const seen = new Set<string>();
  for (const agent of agents) {
    const key = agent.id.toLowerCase();
    if (seen.has(key)) fail(filePath, `duplicate agent id "${agent.id}"`);
    seen.add(key);
  }

  const team: TeamConfig = { version: 1, agents };

  if (parsed.defaultAgentId !== undefined) {
    const defaultAgentId = requireString(parsed.defaultAgentId, "defaultAgentId", filePath);
    const target = agents.find((a) => a.id === defaultAgentId);
    if (!target) fail(filePath, `defaultAgentId "${defaultAgentId}" does not reference an agent`);
    if (target.enabled === false) {
      fail(filePath, `defaultAgentId "${defaultAgentId}" references a disabled agent`);
    }
    team.defaultAgentId = defaultAgentId;
  }
  const maxConversationHops = optionalPositiveInt(
    parsed.maxConversationHops,
    "maxConversationHops",
    filePath,
  );
  if (maxConversationHops !== undefined) team.maxConversationHops = maxConversationHops;

  for (const key of Object.keys(parsed)) {
    if (!KNOWN_TEAM_KEYS.has(key)) warnings.push(`unknown field "${key}" ignored`);
  }
  return { team, warnings };
}

export function defaultTeam(): TeamConfig {
  return {
    version: 1,
    defaultAgentId: "architect",
    maxConversationHops: DEFAULT_MAX_CONVERSATION_HOPS,
    agents: [
      {
        id: "architect",
        name: "Architect",
        role: "architecture",
        enabled: true,
        systemPrompt:
          "You are the architect agent. Turn the request into a clear, minimal implementation plan, " +
          "call out risks and edge cases, and hand coding work to @coder. Keep answers concise.",
      },
      {
        id: "coder",
        name: "Coder",
        role: "implementation",
        enabled: true,
        systemPrompt:
          "You are the coder agent. Implement the plan with small, correct changes using the available tools. " +
          "When the work is ready for review, hand off to @reviewer.",
      },
      {
        id: "reviewer",
        name: "Reviewer",
        role: "review",
        enabled: true,
        systemPrompt:
          "You are the reviewer agent. Check the implementation for correctness, security and style issues. " +
          "Report findings clearly and hand back to @coder when fixes are needed.",
      },
    ],
  };
}

export function defaultTeamTemplate(): string {
  return `${JSON.stringify(defaultTeam(), null, 2)}\n`;
}

export async function loadTeam(workspaceRoot: string): Promise<TeamLoadResult> {
  const filePath = path.join(workspaceRoot, ".agents", "agents.json");

  let realFile: string;
  try {
    realFile = await fs.realpath(filePath);
  } catch (err) {
    if (isNotFound(err)) return { team: defaultTeam(), source: "default", warnings: [] };
    throw new Error(`Cannot resolve team file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const realRoot = await fs.realpath(workspaceRoot);
  // Symlink escape guard: never read team definitions outside the real workspace root.
  if (!isInside(realRoot, realFile)) {
    throw new Error(`Team file ${filePath} resolves outside the workspace; symlink escape rejected`);
  }

  let raw: string;
  try {
    raw = await fs.readFile(realFile, "utf8");
  } catch (err) {
    if (isNotFound(err)) return { team: defaultTeam(), source: "default", warnings: [] };
    throw new Error(`Cannot read team file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Do not include parser details: they can echo file content, including secrets.
    throw new Error(`Invalid JSON in team file ${filePath}`);
  }

  assertNoSecrets(parsed, filePath);
  const { team, warnings } = parseTeam(parsed, filePath);
  return { team, source: "file", warnings };
}

export function toRoleAssignments(team: TeamConfig): RoleModelAssignment[] {
  return team.agents.flatMap((agent) =>
    agent.model
      ? [{ role: agent.id, primary: agent.model, fallbacks: agent.fallbacks ?? [] }]
      : [],
  );
}

/** Structural subset of ProviderRouter so tests can supply fakes. */
export interface RoleAssignmentTarget {
  resolveForRole(role: string): ModelRef[];
  setRoleAssignments(assignments: RoleModelAssignment[]): void;
}

export function applyTeamToRouter(team: TeamConfig, router: RoleAssignmentTarget): void {
  const assignments = toRoleAssignments(team);
  const teamRoles = new Set(assignments.map((a) => a.role));

  // setRoleAssignments replaces the whole map, so keep settings-based roles for agents without a model.
  const preserved: RoleModelAssignment[] = [];
  for (const agent of team.agents) {
    if (teamRoles.has(agent.id)) continue;
    try {
      const chain = router.resolveForRole(agent.id);
      if (chain.length > 0) {
        preserved.push({ role: agent.id, primary: chain[0], fallbacks: chain.slice(1) });
      }
    } catch {
      // No settings assignment for this role; nothing to preserve.
    }
  }
  router.setRoleAssignments([...preserved, ...assignments]);
}