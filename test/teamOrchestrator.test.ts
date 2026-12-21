import { describe, expect, it } from "vitest";
import { ChatRequest, ChatResponse, ChatUsage, ToolCall } from "../src/providers/types";
import { AgentModelClient, AgentTool, KillSwitch, ToolRegistryImpl } from "../src/core/agent";
import {
  AgentEventBusImpl,
  AgentProfile,
  TeamConfig,
  TeamControlEvent,
  TeamOrchestrator,
} from "../src/core/orchestrator";

class FunctionModel implements AgentModelClient {
  readonly calls: Array<{ role: string; request: ChatRequest }> = [];

  constructor(private readonly respond: (role: string, request: ChatRequest) => ChatResponse) {}

  async chatForRole(role: string, request: ChatRequest): Promise<ChatResponse> {
    this.calls.push({ role, request });
    return this.respond(role, request);
  }
}

function textResponse(text: string, usage?: ChatUsage): ChatResponse {
  return { text, toolCalls: [], finishReason: "stop", usage };
}

function toolResponse(calls: ToolCall[], usage?: ChatUsage): ChatResponse {
  return { text: "", toolCalls: calls, finishReason: "tool-calls", usage };
}

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

function agent(id: string, overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    role: id,
    systemPrompt: `You are ${id}.`,
    enabled: true,
    ...overrides,
  };
}

function team(agents: AgentProfile[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return { version: 1, agents, ...overrides };
}

const echoTool: AgentTool = {
  name: "echo",
  description: "Echo the input back",
  inputSchema: { type: "object" },
  async execute(input) {
    return { output: `echo:${JSON.stringify(input)}` };
  },
};

const dangerTool: AgentTool = {
  name: "danger",
  description: "A tool some agents must not see",
  inputSchema: { type: "object" },
  async execute() {
    return { output: "danger ran" };
  },
};

function setup(respond: (role: string, request: ChatRequest) => ChatResponse) {
  const registry = new ToolRegistryImpl();
  registry.register(echoTool);
  registry.register(dangerTool);
  const model = new FunctionModel(respond);
  const killSwitch = new KillSwitch();
  const bus = new AgentEventBusImpl();
  let counter = 0;
  const orchestrator = new TeamOrchestrator({
    model,
    tools: registry,
    killSwitch,
    eventBus: bus,
    workspaceRoot: "/tmp/easycode-team-test",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    idFactory: () => `id-${(counter += 1)}`,
  });
  return { registry, model, killSwitch, bus, orchestrator };
}

describe("TeamOrchestrator", () => {
  it("completes a single-agent turn and publishes user + reply to the bus", async () => {
    const { orchestrator, model, bus } = setup(() =>
      textResponse("done", { inputTokens: 3, outputTokens: 2 }),
    );
    const result = await orchestrator.run({ team: team([agent("coder")]), prompt: "hi" });

    expect(result.status).toBe("completed");
    expect(result.hops).toBe(0);
    expect(result.finalText).toBe("done");
    expect(result.totalTokens).toBe(5);
    expect(result.error).toBeUndefined();
    expect(model.calls.map((c) => c.role)).toEqual(["coder"]);

    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toMatchObject({ from: "user", to: "coder", content: "hi", hop: 0 });
    expect(result.messages[1]).toMatchObject({ from: "coder", to: "user", content: "done" });
    expect(result.messages.every((m) => m.conversationId === result.conversationId)).toBe(true);
    expect(bus.getHistory(result.conversationId)).toEqual(result.messages);
  });

  it("hands off architect -> coder -> reviewer via @mentions", async () => {
    const replies: Record<string, string> = {
      architect: "Plan ready. @coder build it.",
      coder: "Built. @reviewer please check.",
      reviewer: "LGTM.",
    };
    const { orchestrator, model } = setup((role) =>
      textResponse(replies[role], { inputTokens: 1, outputTokens: 1 }),
    );
    const result = await orchestrator.run({
      team: team([agent("architect"), agent("coder"), agent("reviewer")], {
        defaultAgentId: "architect",
      }),
      prompt: "build a feature",
    });

    expect(result.status).toBe("completed");
    expect(result.hops).toBe(2);
    expect(result.totalTokens).toBe(6);
    expect(result.finalText).toBe("LGTM.");
    expect(model.calls.map((c) => c.role)).toEqual(["architect", "coder", "reviewer"]);

    expect(result.messages.map((m) => [m.from, m.to])).toEqual([
      ["user", "architect"],
      ["architect", "coder"],
      ["coder", "reviewer"],
      ["reviewer", "user"],
    ]);

    const coderPrompt = model.calls[1].request.messages.find((m) => m.role === "user")?.content;
    expect(coderPrompt).toContain("architect");
    expect(coderPrompt).toContain("Plan ready. @coder build it.");

    const architectSystem = model.calls[0].request.messages[0].content;
    expect(architectSystem).toContain("You are architect.");
    expect(architectSystem).toContain("@coder");
    expect(architectSystem).toContain("@reviewer");
  });

  it("cuts infinite ping-pong with maxConversationHops", async () => {
    const { orchestrator, model } = setup((role) =>
      textResponse(role === "architect" ? "@coder go" : "@architect go"),
    );
    const result = await orchestrator.run({
      team: team([agent("architect"), agent("coder")], {
        defaultAgentId: "architect",
        maxConversationHops: 3,
      }),
      prompt: "loop forever",
    });

    expect(result.status).toBe("max-conversation-hops");
    expect(result.hops).toBe(3);
    expect(model.calls.map((c) => c.role)).toEqual(["architect", "coder", "architect", "coder"]);
  });

  it("stops the whole conversation mid-handoff via KillSwitch.abortAll", async () => {
    const { orchestrator, model, killSwitch, bus } = setup(() => textResponse("@coder go"));
    bus.subscribe((m) => {
      if (m.from === "architect") killSwitch.abortAll();
    });
    const result = await orchestrator.run({
      team: team([agent("architect"), agent("coder")], { defaultAgentId: "architect" }),
      prompt: "start",
    });

    expect(result.status).toBe("aborted");
    expect(model.calls.map((c) => c.role)).toEqual(["architect"]);
    expect(killSwitch.activeRunIds()).toEqual([]);
  });

  it("respects an external signal aborted before the run", async () => {
    const { orchestrator, model } = setup(() => textResponse("never reached"));
    const controller = new AbortController();
    controller.abort();
    const result = await orchestrator.run({
      team: team([agent("coder")]),
      prompt: "hi",
      signal: controller.signal,
    });
    expect(result.status).toBe("aborted");
    expect(model.calls).toHaveLength(0);
  });

  it("exposes only allowed tools to the model", async () => {
    const { orchestrator, model } = setup(() => textResponse("ok"));
    const result = await orchestrator.run({
      team: team([agent("coder", { allowedTools: ["echo"] })]),
      prompt: "hi",
    });
    expect(result.status).toBe("completed");
    expect(model.calls[0].request.tools?.map((t) => t.name)).toEqual(["echo"]);
  });

  it("treats disallowed tools as unknown when the model calls them anyway", async () => {
    let turn = 0;
    const { orchestrator, model } = setup(() => {
      turn += 1;
      return turn === 1
        ? toolResponse([call("d1", "danger", {})])
        : textResponse("recovered");
    });
    const result = await orchestrator.run({
      team: team([agent("coder", { allowedTools: ["echo"] })]),
      prompt: "hi",
    });
    expect(result.status).toBe("completed");
    const toolMessage = model.calls[1].request.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toBe("Unknown tool: danger");
  });

  it("errors on an unknown target agent", async () => {
    const { orchestrator, model } = setup(() => textResponse("never reached"));
    const result = await orchestrator.run({
      team: team([agent("coder")]),
      prompt: "hi",
      targetAgentId: "ghost",
    });
    expect(result.status).toBe("error");
    expect(result.error).toContain("ghost");
    expect(model.calls).toHaveLength(0);
    expect(result.messages).toEqual([]);
  });

  it("errors on a disabled target agent", async () => {
    const { orchestrator, model } = setup(() => textResponse("never reached"));
    const result = await orchestrator.run({
      team: team([agent("coder", { enabled: false })]),
      prompt: "hi",
      targetAgentId: "coder",
    });
    expect(result.status).toBe("error");
    expect(result.error).toContain("disabled");
    expect(model.calls).toHaveLength(0);
  });

  it("falls back to the first enabled agent when no default is set", async () => {
    const { orchestrator, model } = setup(() => textResponse("ok"));
    const result = await orchestrator.run({
      team: team([agent("architect", { enabled: false }), agent("coder")]),
      prompt: "hi",
    });
    expect(result.status).toBe("completed");
    expect(model.calls[0].role).toBe("coder");
  });

  it("maps agent max-hops and token budgets to team statuses", async () => {
    const hopsRun = setup(() => toolResponse([call("c1", "echo", {})]));
    const hopsResult = await hopsRun.orchestrator.run({
      team: team([agent("coder", { maxHops: 1 })]),
      prompt: "hi",
    });
    expect(hopsResult.status).toBe("max-hops");

    const tokensRun = setup(() => textResponse("ok", { inputTokens: 50, outputTokens: 50 }));
    const tokensResult = await tokensRun.orchestrator.run({
      team: team([agent("coder", { maxTokens: 10 })]),
      prompt: "hi",
    });
    expect(tokensResult.status).toBe("token-budget-exceeded");
    expect(tokensResult.totalTokens).toBe(100);
  });

  it("reports model errors without throwing", async () => {
    const { orchestrator } = setup(() => {
      throw new Error("provider boom");
    });
    const result = await orchestrator.run({ team: team([agent("coder")]), prompt: "hi" });
    expect(result.status).toBe("error");
    expect(result.error).toBe("provider boom");
  });

  it("emits control events for start, handoff and completion", async () => {
    const { orchestrator, bus } = setup((role) =>
      textResponse(role === "architect" ? "@coder go" : "done"),
    );
    const events: TeamControlEvent[] = [];
    bus.subscribeToControl((e) => events.push(e));
    const result = await orchestrator.run({
      team: team([agent("architect"), agent("coder")], { defaultAgentId: "architect" }),
      prompt: "hi",
    });
    expect(events.map((e) => e.type)).toEqual([
      "team-run-start",
      "team-handoff",
      "team-run-complete",
    ]);
    expect(events[0]).toMatchObject({ targetAgentId: "architect" });
    expect(events[1]).toMatchObject({ from: "architect", to: "coder", hop: 1 });
    expect(events[2]).toMatchObject({ status: "completed", conversationId: result.conversationId });
  });
});