import { describe, expect, it, vi } from "vitest";
import { ChatRequest, ChatResponse, ChatUsage, ToolCall } from "../src/providers/types";
import { ProjectContext } from "../src/core/context";
import {
  AgentEvent,
  AgentLoop,
  AgentModelClient,
  AgentTool,
  KillSwitch,
  ToolRegistryImpl,
} from "../src/core/agent";

class ScriptedModel implements AgentModelClient {
  readonly requests: ChatRequest[] = [];
  readonly roles: string[] = [];

  constructor(private readonly script: Array<ChatResponse | Error>) {}

  async chatForRole(role: string, request: ChatRequest): Promise<ChatResponse> {
    this.roles.push(role);
    this.requests.push(request);
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    if (next instanceof Error) throw next;
    return next;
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

const echoTool: AgentTool = {
  name: "echo",
  description: "Echo the input back",
  inputSchema: { type: "object" },
  async execute(input) {
    return { output: `echo:${JSON.stringify(input)}` };
  },
};

function setup(script: Array<ChatResponse | Error>, extraTools: AgentTool[] = []) {
  const registry = new ToolRegistryImpl();
  registry.register(echoTool);
  for (const t of extraTools) registry.register(t);
  const model = new ScriptedModel(script);
  const killSwitch = new KillSwitch();
  const events: AgentEvent[] = [];
  const loop = new AgentLoop({
    model,
    tools: registry,
    killSwitch,
    workspaceRoot: "/tmp/easycode-agent-test",
  });
  return { registry, model, killSwitch, events, loop };
}

function baseOptions(events: AgentEvent[]) {
  return {
    runId: "run-1",
    role: "coder",
    userPrompt: "do the thing",
    onEvent: (e: AgentEvent) => events.push(e),
  };
}

const projectContext: ProjectContext = {
  environment: {
    os: "test",
    arch: "x64",
    nodeVersion: "v20.0.0",
    workspaceRoot: "/tmp/easycode-agent-test",
    packageManager: "npm",
    git: { isRepo: false },
  },
  rules: [],
  extraSections: [],
  renderedSystemPrompt: "PROJECT CONTEXT",
  collectedAt: new Date("2026-01-01T00:00:00.000Z"),
};

describe("AgentLoop", () => {
  it("runs a multi-hop tool cycle and completes", async () => {
    const { loop, model, events } = setup([
      toolResponse([call("c1", "echo", { v: 1 })], { inputTokens: 10, outputTokens: 5 }),
      toolResponse([call("c2", "echo", { v: 2 })]),
      textResponse("All done", { inputTokens: 1, outputTokens: 1 }),
    ]);
    const result = await loop.run(baseOptions(events));

    expect(result.status).toBe("completed");
    expect(result.finalText).toBe("All done");
    expect(result.hops).toBe(3);
    expect(result.totalTokens).toBe(17);
    expect(result.runId).toBe("run-1");
    expect(result.error).toBeUndefined();
    expect(model.roles).toEqual(["coder", "coder", "coder"]);

    expect(result.messages[0]).toEqual({ role: "user", content: "do the thing" });
    const toolMessages = result.messages.filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(["c1", "c2"]);
    expect(toolMessages[0].content).toBe('echo:{"v":1}');
    const assistantWithCalls = result.messages.find(
      (m) => m.role === "assistant" && m.toolCalls,
    );
    expect(assistantWithCalls?.toolCalls?.[0].id).toBe("c1");

    const definitions = model.requests[0].tools ?? [];
    expect(definitions).toEqual([
      { name: "echo", description: "Echo the input back", parameters: { type: "object" } },
    ]);

    expect(events.map((e) => e.type)).toEqual([
      "run-start",
      "hop-start",
      "assistant-message",
      "tool-call-start",
      "tool-call-result",
      "hop-start",
      "assistant-message",
      "tool-call-start",
      "tool-call-result",
      "hop-start",
      "assistant-message",
      "run-complete",
    ]);
    expect(events.every((e) => e.runId === "run-1")).toBe(true);
    const last = events[events.length - 1];
    expect(last.type === "run-complete" && last.status).toBe("completed");
  });

  it("joins systemPrompt and projectContext into the system message", async () => {
    const { loop, model, events } = setup([textResponse("ok")]);
    await loop.run({
      ...baseOptions(events),
      systemPrompt: "CUSTOM SYS",
      projectContext,
    });
    expect(model.requests[0].messages[0]).toEqual({
      role: "system",
      content: "CUSTOM SYS\n\nPROJECT CONTEXT",
    });
  });

  it("uses only the project context prompt when no systemPrompt is given", async () => {
    const { loop, model, events } = setup([textResponse("ok")]);
    await loop.run({ ...baseOptions(events), projectContext });
    expect(model.requests[0].messages[0].content).toBe("PROJECT CONTEXT");
  });

  it("stops with max-hops when the model keeps requesting tools", async () => {
    const { loop, events } = setup([
      toolResponse([call("c1", "echo", {})]),
      toolResponse([call("c2", "echo", {})]),
      toolResponse([call("c3", "echo", {})]),
    ]);
    const result = await loop.run({ ...baseOptions(events), budget: { maxHops: 2 } });
    expect(result.status).toBe("max-hops");
    expect(result.hops).toBe(2);
    const budgetEvent = events.find((e) => e.type === "budget-exceeded");
    expect(budgetEvent?.type === "budget-exceeded" && budgetEvent.budget).toBe("max-hops");
    expect(events[events.length - 1].type).toBe("run-complete");
  });

  it("defaults maxHops to 10", async () => {
    const { loop, events } = setup(
      Array.from({ length: 12 }, (_, i) => toolResponse([call(`c${i}`, "echo", {})])),
    );
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("max-hops");
    expect(result.hops).toBe(10);
  });

  it("stops with token-budget-exceeded when usage passes maxTokens", async () => {
    const usage = { inputTokens: 50, outputTokens: 50 };
    const { loop, events } = setup([
      toolResponse([call("c1", "echo", {})], usage),
      toolResponse([call("c2", "echo", {})], usage),
      textResponse("never reached"),
    ]);
    const result = await loop.run({ ...baseOptions(events), budget: { maxTokens: 150 } });
    expect(result.status).toBe("token-budget-exceeded");
    expect(result.hops).toBe(2);
    expect(result.totalTokens).toBe(200);
    const budgetEvent = events.find((e) => e.type === "budget-exceeded");
    expect(budgetEvent?.type === "budget-exceeded" && budgetEvent.budget).toBe("max-tokens");
    expect(budgetEvent?.type === "budget-exceeded" && budgetEvent.actual).toBe(200);
  });

  it("aborts mid-run from inside a tool via the KillSwitch", async () => {
    const killSwitch = new KillSwitch();
    const aborter: AgentTool = {
      name: "aborter",
      description: "Aborts the run",
      inputSchema: { type: "object" },
      async execute() {
        killSwitch.abort("run-1");
        return { output: "aborting" };
      },
    };
    const registry = new ToolRegistryImpl();
    registry.register(aborter);
    const model = new ScriptedModel([
      toolResponse([call("a1", "aborter", {})]),
      textResponse("never reached"),
    ]);
    const events: AgentEvent[] = [];
    const loop = new AgentLoop({
      model,
      tools: registry,
      killSwitch,
      workspaceRoot: "/tmp/easycode-agent-test",
    });
    const result = await loop.run(baseOptions(events));

    expect(result.status).toBe("aborted");
    expect(model.requests).toHaveLength(1);
    expect(events.map((e) => e.type)).toContain("aborted");
    expect(events[events.length - 1].type).toBe("run-complete");
    expect(killSwitch.activeRunIds()).toEqual([]);
  });

  it("aborts between hops via an external signal", async () => {
    const controller = new AbortController();
    const aborter: AgentTool = {
      name: "aborter",
      description: "Aborts the run",
      inputSchema: { type: "object" },
      async execute() {
        controller.abort();
        return { output: "aborting" };
      },
    };
    const { loop, model, events } = setup(
      [toolResponse([call("a1", "aborter", {})]), textResponse("never reached")],
      [aborter],
    );
    const result = await loop.run({ ...baseOptions(events), signal: controller.signal });
    expect(result.status).toBe("aborted");
    expect(model.requests).toHaveLength(1);
  });

  it("aborts before the first model call when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { loop, model, events } = setup([textResponse("never reached")]);
    const result = await loop.run({ ...baseOptions(events), signal: controller.signal });
    expect(result.status).toBe("aborted");
    expect(model.requests).toHaveLength(0);
    expect(result.hops).toBe(0);
  });

  it("denies approval-required tools when no handler is provided", async () => {
    const execute = vi.fn(async () => ({ output: "should not run" }));
    const guarded: AgentTool = {
      name: "guarded",
      description: "Needs approval",
      inputSchema: { type: "object" },
      requiresApproval: true,
      execute,
    };
    const { loop, events } = setup(
      [toolResponse([call("g1", "guarded", {})]), textResponse("continued")],
      [guarded],
    );
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("completed");
    expect(execute).not.toHaveBeenCalled();
    const toolMessage = result.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toBe("Tool execution was not approved");
  });

  it("denies when the handler returns false or throws", async () => {
    const execute = vi.fn(async () => ({ output: "should not run" }));
    const guarded: AgentTool = {
      name: "guarded",
      description: "Needs approval",
      inputSchema: { type: "object" },
      requiresApproval: true,
      execute,
    };
    for (const handler of [async () => false, async () => {
      throw new Error("handler exploded");
    }]) {
      const { loop, events } = setup(
        [toolResponse([call("g1", "guarded", {})]), textResponse("continued")],
        [guarded],
      );
      const result = await loop.run({ ...baseOptions(events), approvalHandler: handler });
      expect(result.status).toBe("completed");
      expect(result.messages.find((m) => m.role === "tool")?.content).toBe(
        "Tool execution was not approved",
      );
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("executes approval-required tools when the handler approves", async () => {
    const guarded: AgentTool = {
      name: "guarded",
      description: "Needs approval",
      inputSchema: { type: "object" },
      requiresApproval: true,
      async execute() {
        return { output: "approved work done" };
      },
    };
    const { loop, events } = setup(
      [toolResponse([call("g1", "guarded", {})]), textResponse("continued")],
      [guarded],
    );
    const approvalHandler = vi.fn(async () => true);
    const result = await loop.run({ ...baseOptions(events), approvalHandler });
    expect(approvalHandler).toHaveBeenCalledOnce();
    expect(result.messages.find((m) => m.role === "tool")?.content).toBe("approved work done");
    expect(result.status).toBe("completed");
  });

  it("turns malformed JSON arguments into a tool error and continues", async () => {
    const badCall: ToolCall = { id: "b1", name: "echo", arguments: "{not valid json" };
    const { loop, events } = setup([
      toolResponse([badCall]),
      textResponse("recovered"),
    ]);
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("completed");
    const toolMessage = result.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("Invalid JSON arguments");
    const resultEvent = events.find((e) => e.type === "tool-call-result");
    expect(resultEvent?.type === "tool-call-result" && resultEvent.isError).toBe(true);
  });

  it("returns a tool error for unknown tools", async () => {
    const { loop, events } = setup([
      toolResponse([call("u1", "does_not_exist", {})]),
      textResponse("recovered"),
    ]);
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("completed");
    expect(result.messages.find((m) => m.role === "tool")?.content).toBe(
      "Unknown tool: does_not_exist",
    );
  });

  it("rejects extra tool calls beyond maxToolCallsPerTurn", async () => {
    const { loop, events } = setup([
      toolResponse([call("t1", "echo", { n: 1 }), call("t2", "echo", { n: 2 })]),
      textResponse("done"),
    ]);
    const result = await loop.run({
      ...baseOptions(events),
      budget: { maxToolCallsPerTurn: 1 },
    });
    const toolMessages = result.messages.filter((m) => m.role === "tool");
    expect(toolMessages[0].content).toBe('echo:{"n":1}');
    expect(toolMessages[1].content).toBe("too many tool calls in one turn");
    expect(result.status).toBe("completed");
  });

  it("turns a throwing tool into a tool error without crashing", async () => {
    const thrower: AgentTool = {
      name: "thrower",
      description: "Throws",
      inputSchema: { type: "object" },
      async execute() {
        throw new Error("tool failed");
      },
    };
    const { loop, events } = setup(
      [toolResponse([call("x1", "thrower", {})]), textResponse("recovered")],
      [thrower],
    );
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("completed");
    const toolMessage = result.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toBe("tool failed");
    expect(toolMessage?.content).not.toContain("at ");
  });

  it("reports model errors as status error and never throws", async () => {
    const { loop, events } = setup([new Error("provider boom")]);
    const result = await loop.run(baseOptions(events));
    expect(result.status).toBe("error");
    expect(result.error).toBe("provider boom");
    expect(events.map((e) => e.type)).toEqual([
      "run-start",
      "hop-start",
      "run-error",
      "run-complete",
    ]);
  });

  it("survives a throwing event listener", async () => {
    const { loop } = setup([textResponse("ok")]);
    const result = await loop.run({
      runId: "run-1",
      role: "coder",
      userPrompt: "hi",
      onEvent: () => {
        throw new Error("listener broke");
      },
    });
    expect(result.status).toBe("completed");
  });

  it("generates a run id when none is provided and unregisters it afterwards", async () => {
    const { loop, killSwitch } = setup([textResponse("ok")]);
    const result = await loop.run({ role: "coder", userPrompt: "hi" });
    expect(result.runId.length).toBeGreaterThan(0);
    expect(killSwitch.activeRunIds()).toEqual([]);
  });
});