import {
  AgentEventBus,
  AgentMessage,
  ControlEventListener,
  EventBusListener,
  TeamControlEvent,
} from "./types";

export interface AgentEventBusOptions {
  maxHistoryPerConversation?: number;
}

const DEFAULT_MAX_HISTORY = 200;

export class AgentEventBusImpl implements AgentEventBus {
  private readonly listeners = new Set<EventBusListener>();
  private readonly agentListeners = new Map<string, Set<EventBusListener>>();
  private readonly controlListeners = new Set<ControlEventListener>();
  private readonly history = new Map<string, AgentMessage[]>();
  private readonly maxHistoryPerConversation: number;

  constructor(options: AgentEventBusOptions = {}) {
    this.maxHistoryPerConversation = options.maxHistoryPerConversation ?? DEFAULT_MAX_HISTORY;
  }

  publish(message: AgentMessage): void {
    const list = this.history.get(message.conversationId) ?? [];
    list.push(message);
    while (list.length > this.maxHistoryPerConversation) list.shift();
    this.history.set(message.conversationId, list);

    for (const listener of [...this.listeners]) this.deliver(listener, message);
    for (const [agentId, listeners] of [...this.agentListeners]) {
      if (!this.matchesAgent(agentId, message)) continue;
      for (const listener of [...listeners]) this.deliver(listener, message);
    }
  }

  subscribe(listener: EventBusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeToAgent(agentId: string, listener: EventBusListener): () => void {
    const listeners = this.agentListeners.get(agentId) ?? new Set<EventBusListener>();
    listeners.add(listener);
    this.agentListeners.set(agentId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.agentListeners.delete(agentId);
    };
  }

  getHistory(conversationId?: string): AgentMessage[] {
    if (conversationId !== undefined) return [...(this.history.get(conversationId) ?? [])];
    return [...this.history.values()].flat();
  }

  clearHistory(conversationId?: string): void {
    if (conversationId !== undefined) this.history.delete(conversationId);
    else this.history.clear();
  }

  publishControl(event: TeamControlEvent): void {
    for (const listener of [...this.controlListeners]) {
      try {
        listener(event);
      } catch {
        // A failing control listener must never break the run.
      }
    }
  }

  subscribeToControl(listener: ControlEventListener): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  private matchesAgent(agentId: string, message: AgentMessage): boolean {
    return (
      message.from === agentId ||
      message.to === agentId ||
      message.to === "broadcast" ||
      message.mentions.includes(agentId)
    );
  }

  private deliver(listener: EventBusListener, message: AgentMessage): void {
    try {
      listener(message);
    } catch {
      // A failing listener must never block other listeners.
    }
  }
}

export function extractMentions(text: string, knownAgentIds: readonly string[]): string[] {
  const canonical = new Map<string, string>();
  for (const id of knownAgentIds) canonical.set(id.toLowerCase(), id);

  const found: string[] = [];
  const seen = new Set<string>();
  const mentionRe = /@([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = mentionRe.exec(text)) !== null) {
    const before = match.index > 0 ? text[match.index - 1] : "";
    // Skip email-like tokens such as a@b.
    if (/[a-zA-Z0-9]/.test(before)) continue;
    const id = canonical.get(match[1].toLowerCase());
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}