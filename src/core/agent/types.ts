import { ChatMessage, ChatRequest, ChatResponse, ToolCall } from "../../providers/types";
import { ProjectContext } from "../context/types";

export interface ToolExecutionContext {
  workspaceRoot: string;
  signal?: AbortSignal;
}

export interface ToolExecutionResult {
  output: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema for the tool arguments. */
  inputSchema: Record<string, unknown>;
  requiresApproval?: boolean;
  execute(input: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}

/** Extension point: external (open-core) modules register tools without touching core. */
export interface ToolRegistry {
  register(tool: AgentTool, options?: { replace?: boolean }): void;
  unregister(name: string): boolean;
  get(name: string): AgentTool | undefined;
  has(name: string): boolean;
  list(): AgentTool[];
}

/** Duplicate names throw unless { replace: true } is passed, so tools are never silently shadowed. */
export class ToolRegistryImpl implements ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  register(tool: AgentTool, options?: { replace?: boolean }): void {
    if (!tool.name) throw new Error("Tool name must be a non-empty string");
    if (this.tools.has(tool.name) && options?.replace !== true) {
      throw new Error(`Tool "${tool.name}" is already registered; pass { replace: true } to override`);
    }
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): AgentTool[] {
    return [...this.tools.values()];
  }
}

export interface AgentBudget {
  /** Maximum model round-trips per run. Defaults to 10. */
  maxHops?: number;
  /** Stop once accumulated input + output tokens exceed this value. */
  maxTokens?: number;
  /** Extra tool calls beyond this limit in one turn get an error result. */
  maxToolCallsPerTurn?: number;
}

/** Structural subset of ProviderRouter so tests can supply fakes. */
export interface AgentModelClient {
  chatForRole(role: string, request: ChatRequest): Promise<ChatResponse>;
}

export interface AgentRunOptions {
  runId?: string;
  role: string;
  userPrompt: string;
  systemPrompt?: string;
  projectContext?: ProjectContext;
  budget?: AgentBudget;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  approvalHandler?: (call: ToolCall, tool: AgentTool) => Promise<boolean>;
}

export type AgentRunStatus =
  | "completed"
  | "max-hops"
  | "token-budget-exceeded"
  | "aborted"
  | "error";

export type AgentEvent =
  | { type: "run-start"; runId: string; role: string }
  | { type: "hop-start"; runId: string; hop: number }
  | { type: "assistant-message"; runId: string; text: string; toolCalls: ToolCall[] }
  | { type: "tool-call-start"; runId: string; call: ToolCall }
  | {
      type: "tool-call-result";
      runId: string;
      callId: string;
      output: string;
      isError: boolean;
    }
  | {
      type: "budget-exceeded";
      runId: string;
      budget: "max-hops" | "max-tokens";
      limit: number;
      actual: number;
    }
  | { type: "aborted"; runId: string }
  | { type: "run-complete"; runId: string; status: AgentRunStatus; hops: number; totalTokens: number }
  | { type: "run-error"; runId: string; error: string };

export interface AgentRunResult {
  runId: string;
  status: AgentRunStatus;
  finalText: string;
  hops: number;
  totalTokens: number;
  messages: ChatMessage[];
  error?: string;
}