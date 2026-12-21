import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RoleModelAssignment } from "../src/providers/types";
import {
  applyTeamToRouter,
  defaultTeam,
  defaultTeamTemplate,
  loadTeam,
  toRoleAssignments,
} from "../src/core/orchestrator";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-team-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writeTeam(value: unknown): Promise<string> {
  const dir = path.join(root, ".agents");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "agents.json");
  await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return file;
}

const validTeam = {
  version: 1,
  defaultAgentId: "architect",
  maxConversationHops: 4,
  agents: [
    {
      id: "architect",
      name: "Architect",
      role: "architecture",
      systemPrompt: "Plan the work.",
      model: { providerId: "deepseek", model: "deepseek-chat" },
      fallbacks: [{ providerId: "ollama", model: "llama3.1" }],
      allowedTools: ["read_file"],
      maxHops: 5,
      maxTokens: 1000,
      enabled: true,
    },
    {
      id: "coder",
      name: "Coder",
      role: "implementation",
      systemPrompt: "Write the code.",
    },
  ],
};

describe("loadTeam", () => {
  it("loads a valid team file", async () => {
    await writeTeam(validTeam);
    const result = await loadTeam(root);
    expect(result.source).toBe("file");
    expect(result.warnings).toEqual([]);
    expect(result.team.version).toBe(1);
    expect(result.team.defaultAgentId).toBe("architect");
    expect(result.team.maxConversationHops).toBe(4);
    expect(result.team.agents.map((a) => a.id)).toEqual(["architect", "coder"]);
    expect(result.team.agents[0].model).toEqual({ providerId: "deepseek", model: "deepseek-chat" });
    expect(result.team.agents[0].allowedTools).toEqual(["read_file"]);
    expect(result.team.agents[0].maxTokens).toBe(1000);
  });

  it("returns the built-in default team when the file is missing", async () => {
    const result = await loadTeam(root);
    expect(result.source).toBe("default");
    expect(result.warnings).toEqual([]);
    expect(result.team.agents.map((a) => a.id)).toEqual(["architect", "coder", "reviewer"]);
    expect(result.team.defaultAgentId).toBe("architect");
    expect(result.team.maxConversationHops).toBe(6);
    for (const agent of result.team.agents) {
      expect(agent.enabled).toBe(true);
      expect(agent.systemPrompt.length).toBeGreaterThan(0);
    }
  });

  it("rejects invalid JSON with the file path in the message", async () => {
    const file = await writeTeam("{not valid json");
    await expect(loadTeam(root)).rejects.toThrow(`Invalid JSON in team file ${file}`);
  });

  it("rejects a wrong version", async () => {
    await writeTeam({ ...validTeam, version: 2 });
    await expect(loadTeam(root)).rejects.toThrow(/version must be 1/);
  });

  it("rejects an empty agents array", async () => {
    await writeTeam({ version: 1, agents: [] });
    await expect(loadTeam(root)).rejects.toThrow(/agents must be a non-empty array/);
  });

  it("rejects missing required string fields", async () => {
    const broken = {
      version: 1,
      agents: [{ id: "coder", name: "Coder", role: "implementation" }],
    };
    await writeTeam(broken);
    await expect(loadTeam(root)).rejects.toThrow(/systemPrompt must be a non-empty string/);
  });

  it("rejects malformed and reserved agent ids", async () => {
    for (const id of ["Bad Id!", "user", "broadcast", "_leading"]) {
      await writeTeam({
        version: 1,
        agents: [{ id, name: "X", role: "r", systemPrompt: "s" }],
      });
      await expect(loadTeam(root)).rejects.toThrow(/id/);
    }
  });

  it("rejects duplicate agent ids", async () => {
    await writeTeam({
      version: 1,
      agents: [
        { id: "coder", name: "A", role: "r", systemPrompt: "s" },
        { id: "coder", name: "B", role: "r", systemPrompt: "s" },
      ],
    });
    await expect(loadTeam(root)).rejects.toThrow(/duplicate agent id/);
  });

  it("rejects a defaultAgentId that is unknown or disabled", async () => {
    await writeTeam({ ...validTeam, defaultAgentId: "ghost" });
    await expect(loadTeam(root)).rejects.toThrow(/does not reference an agent/);

    await writeTeam({
      version: 1,
      defaultAgentId: "coder",
      agents: [{ id: "coder", name: "Coder", role: "r", systemPrompt: "s", enabled: false }],
    });
    await expect(loadTeam(root)).rejects.toThrow(/disabled agent/);
  });

  it("rejects non-positive or fractional maxConversationHops", async () => {
    for (const value of [0, -1, 2.5]) {
      await writeTeam({ ...validTeam, maxConversationHops: value });
      await expect(loadTeam(root)).rejects.toThrow(/maxConversationHops must be a positive integer/);
    }
  });

  it("rejects secret-like keys anywhere without leaking the value", async () => {
    const secretValue = "sk-do-not-leak-123";
    for (const key of ["apiKey", "api_key", "API-KEY", "secret", "authToken", "password", "Authorization"]) {
      await writeTeam({
        version: 1,
        agents: [
          {
            id: "coder",
            name: "Coder",
            role: "r",
            systemPrompt: "s",
            extra: { nested: { [key]: secretValue } },
          },
        ],
      });
      let message = "";
      try {
        await loadTeam(root);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("SecretStorage");
      expect(message).not.toContain(secretValue);
    }
  });

  it("does not treat budget fields like maxTokens as secrets", async () => {
    await writeTeam(validTeam);
    const result = await loadTeam(root);
    expect(result.team.agents[0].maxTokens).toBe(1000);
  });

  it("blocks symlink escapes out of the workspace", async (ctx) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "easycode-team-outside-"));
    try {
      const outsideFile = path.join(outside, "agents.json");
      await fs.writeFile(outsideFile, JSON.stringify(validTeam), "utf8");
      await fs.mkdir(path.join(root, ".agents"), { recursive: true });
      try {
        await fs.symlink(outsideFile, path.join(root, ".agents", "agents.json"));
      } catch {
        ctx.skip();
        return;
      }
      await expect(loadTeam(root)).rejects.toThrow(/outside the workspace/);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("loads the default template as a valid file", async () => {
    await writeTeam(defaultTeamTemplate());
    const result = await loadTeam(root);
    expect(result.source).toBe("file");
    expect(result.warnings).toEqual([]);
    expect(result.team).toEqual(defaultTeam());
  });
});

describe("toRoleAssignments", () => {
  it("maps only agents with a model and defaults fallbacks to empty", async () => {
    await writeTeam(validTeam);
    const { team } = await loadTeam(root);
    expect(toRoleAssignments(team)).toEqual([
      {
        role: "architect",
        primary: { providerId: "deepseek", model: "deepseek-chat" },
        fallbacks: [{ providerId: "ollama", model: "llama3.1" }],
      },
    ]);
  });
});

describe("applyTeamToRouter", () => {
  it("applies team models and preserves settings assignments for agents without a model", async () => {
    await writeTeam(validTeam);
    const { team } = await loadTeam(root);
    const settings: RoleModelAssignment[] = [
      { role: "coder", primary: { providerId: "settings", model: "s-model" }, fallbacks: [] },
    ];
    let applied: RoleModelAssignment[] = [];
    const router = {
      resolveForRole(role: string) {
        const assignment = settings.find((a) => a.role === role);
        if (!assignment) throw new Error(`No model assignment configured for role "${role}"`);
        return [assignment.primary, ...assignment.fallbacks];
      },
      setRoleAssignments(assignments: RoleModelAssignment[]) {
        applied = assignments;
      },
    };
    applyTeamToRouter(team, router);
    expect(applied).toEqual([
      { role: "coder", primary: { providerId: "settings", model: "s-model" }, fallbacks: [] },
      {
        role: "architect",
        primary: { providerId: "deepseek", model: "deepseek-chat" },
        fallbacks: [{ providerId: "ollama", model: "llama3.1" }],
      },
    ]);
  });
});