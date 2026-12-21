import { describe, expect, it, vi } from "vitest";
import { AgentMessage } from "../src/core/orchestrator";
import { AgentEventBusImpl, extractMentions } from "../src/core/orchestrator/eventBus";

let counter = 0;

function message(overrides: Partial<AgentMessage> = {}): AgentMessage {
  counter += 1;
  return {
    id: `m-${counter}`,
    conversationId: "conv-1",
    from: "user",
    to: "coder",
    content: "hello",
    mentions: [],
    hop: 0,
    timestamp: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("AgentEventBusImpl", () => {
  it("delivers published messages to subscribers and stops after unsubscribe", () => {
    const bus = new AgentEventBusImpl();
    const received: AgentMessage[] = [];
    const unsubscribe = bus.subscribe((m) => received.push(m));

    const first = message();
    bus.publish(first);
    expect(received).toEqual([first]);

    unsubscribe();
    bus.publish(message());
    expect(received).toHaveLength(1);
  });

  it("delivers to agent subscribers by from, to, broadcast and mentions", () => {
    const bus = new AgentEventBusImpl();
    const received: AgentMessage[] = [];
    bus.subscribeToAgent("coder", (m) => received.push(m));

    bus.publish(message({ from: "coder", to: "user" }));
    bus.publish(message({ from: "architect", to: "coder" }));
    bus.publish(message({ from: "architect", to: "broadcast" }));
    bus.publish(message({ from: "architect", to: "reviewer", mentions: ["coder"] }));
    bus.publish(message({ from: "architect", to: "reviewer" }));

    expect(received).toHaveLength(4);
  });

  it("stops agent delivery after unsubscribe", () => {
    const bus = new AgentEventBusImpl();
    const listener = vi.fn();
    const unsubscribe = bus.subscribeToAgent("coder", listener);
    bus.publish(message({ to: "coder" }));
    unsubscribe();
    bus.publish(message({ to: "coder" }));
    expect(listener).toHaveBeenCalledOnce();
  });

  it("caps history per conversation and drops the oldest messages", () => {
    const bus = new AgentEventBusImpl({ maxHistoryPerConversation: 3 });
    const sent = Array.from({ length: 5 }, () => message());
    for (const m of sent) bus.publish(m);
    expect(bus.getHistory("conv-1").map((m) => m.id)).toEqual(sent.slice(2).map((m) => m.id));
  });

  it("defaults the history cap to 200", () => {
    const bus = new AgentEventBusImpl();
    for (let i = 0; i < 205; i += 1) bus.publish(message());
    expect(bus.getHistory("conv-1")).toHaveLength(200);
  });

  it("keeps conversations separate and clears history selectively", () => {
    const bus = new AgentEventBusImpl();
    bus.publish(message({ conversationId: "a" }));
    bus.publish(message({ conversationId: "b" }));
    expect(bus.getHistory("a")).toHaveLength(1);
    expect(bus.getHistory()).toHaveLength(2);

    bus.clearHistory("a");
    expect(bus.getHistory("a")).toEqual([]);
    expect(bus.getHistory("b")).toHaveLength(1);

    bus.clearHistory();
    expect(bus.getHistory()).toEqual([]);
  });

  it("isolates failing listeners so others still receive the message", () => {
    const bus = new AgentEventBusImpl();
    const received: AgentMessage[] = [];
    bus.subscribe(() => {
      throw new Error("listener broke");
    });
    bus.subscribe((m) => received.push(m));
    bus.subscribeToAgent("coder", () => {
      throw new Error("agent listener broke");
    });
    const agentReceived: AgentMessage[] = [];
    bus.subscribeToAgent("coder", (m) => agentReceived.push(m));

    const m = message({ to: "coder" });
    expect(() => bus.publish(m)).not.toThrow();
    expect(received).toEqual([m]);
    expect(agentReceived).toEqual([m]);
  });

  it("delivers control events and isolates failing control listeners", () => {
    const bus = new AgentEventBusImpl();
    const events: string[] = [];
    bus.subscribeToControl(() => {
      throw new Error("control listener broke");
    });
    const unsubscribe = bus.subscribeToControl((e) => events.push(e.type));
    bus.publishControl({ type: "team-run-start", conversationId: "c", targetAgentId: "coder" });
    unsubscribe();
    bus.publishControl({ type: "team-run-complete", conversationId: "c", status: "completed" });
    expect(events).toEqual(["team-run-start"]);
  });
});

describe("extractMentions", () => {
  const known = ["coder", "reviewer", "architect"];

  it("matches case-insensitively and returns canonical ids", () => {
    expect(extractMentions("hey @CODER and @Reviewer", known)).toEqual(["coder", "reviewer"]);
  });

  it("deduplicates and keeps order of appearance", () => {
    expect(extractMentions("@reviewer then @coder then @REVIEWER", known)).toEqual([
      "reviewer",
      "coder",
    ]);
  });

  it("ignores unknown ids", () => {
    expect(extractMentions("@ghost and @coder", known)).toEqual(["coder"]);
  });

  it("ignores email-like tokens", () => {
    expect(extractMentions("write to a@coder.com or foo@reviewer", known)).toEqual([]);
  });

  it("finds mentions after punctuation and at the start", () => {
    expect(extractMentions("@coder, (@reviewer) [done]", known)).toEqual(["coder", "reviewer"]);
  });

  it("returns empty for text without mentions", () => {
    expect(extractMentions("no mentions here", known)).toEqual([]);
  });
});