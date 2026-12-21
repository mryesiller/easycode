import { ModelRef } from "../../providers/types";

export const DEFAULT_MAX_CONVERSATION_HOPS = 6;

export interface AgentProfile {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  model?: ModelRef;
  fallbacks?: ModelRef[];
  allowedTools?: string[];
  maxHops?: number;
  maxTokens?: number;
  enabled?: boolean;
}

export interface TeamConfig {
  version: 1;
  defaultAgentId?: string;
  maxConversationHops?: number;
  agents: AgentProfile[];
}

export interface AgentMessage {
  id: string;
  conversationId: string;
  /** "user" or an agent id. */
  from: string;
  /** "user", "broadcast" or an agent id. */
  to: string;
  content: string;
  mentions: string[];
  hop: number;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export type EventBusListener = (message: AgentMessage) => void;

export type TeamRunStatus =
  | "completed"
  | "max-conversation-hops"
  | "aborted"
  | "error"
  | "max-hops"
  | "token-budget-exceeded";

/** Lifecycle events so external (open-core) modules/UI can observe team runs without touching core. */
export type TeamControlEvent =
  | { type: "team-run-start"; conversationId: string; targetAgentId: string }
  | { type: "team-handoff"; conversationId: string; from: string; to: string; hop: number }
  | { type: "team-run-complete"; conversationId: string; status: TeamRunStatus };

export type ControlEventListener = (event: TeamControlEvent) => void;

/** Extension point: external modules subscribe to agent traffic without modifying core. */
export interface AgentEventBus {
  publish(message: AgentMessage): void;
  subscribe(listener: EventBusListener): () => void;
  subscribeToAgent(agentId: string, listener: EventBusListener): () => void;
  getHistory(conversationId?: string): AgentMessage[];
  clearHistory(conversationId?: string): void;
  publishControl(event: TeamControlEvent): void;
  subscribeToControl(listener: ControlEventListener): () => void;
}

export interface TeamRunResult {
  status: TeamRunStatus;
  conversationId: string;
  /** Number of handoffs between agents. */
  hops: number;
  messages: AgentMessage[];
  finalText: string;
  totalTokens: number;
  error?: string;
}