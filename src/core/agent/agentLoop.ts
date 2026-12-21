import {
  ChatMessage,
  ChatRequest,
  ProviderError,
  ToolCall,
  ToolDefinition,
} from "../../providers/types";
import {
  AgentBudget,
  AgentEvent,
  AgentModelClient,
  AgentRunOptions,
  AgentRunResult,
  AgentRunStatus,
  ToolExecutionResult,
  ToolRegistry,
} from "./types";
import { KillSwitch, createRunId } from "./killSwitch";

const DEFAULT_MAX_HOPS = 10;

export interface AgentLoopOptions {
  model: AgentModelClient;
  tools: ToolRegistry;
  killSwitch?: KillSwitch;
  workspaceRoot: string;
}

class RunAbortedError extends Error {}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
  if (err instanceof RunAbortedError) return true;
  if (err instanceof ProviderError) return err.kind === "aborted";
  return err instanceof Error && err.name === "AbortError";
}

function linkSignal(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = (): void => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

export class AgentLoop {
  constructor(private readonly options: AgentLoopOptions) {}

  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const runId = options.runId ?? createRunId();
    const controller = new AbortController();
    const unlink = linkSignal(controller, options.signal);
    const emit = (event: AgentEvent): void => {
      try {
        options.onEvent?.(event);
      } catch {
        // A failing event listener must never break the run.
      }
    };

    const budget: AgentBudget = options.budget ?? {};
    const maxHops = budget.maxHops ?? DEFAULT_MAX_HOPS;
    const messages: ChatMessage[] = [];
    let status: AgentRunStatus = "error";
    let finalText = "";
    let hops = 0;
    let totalTokens = 0;
    let error: string | undefined;

    try {
      this.options.killSwitch?.register(runId, controller);
      emit({ type: "run-start", runId, role: options.role });

      const systemParts: string[] = [];
      if (options.systemPrompt) systemParts.push(options.systemPrompt);
      if (options.projectContext) systemParts.push(options.projectContext.renderedSystemPrompt);
      if (systemParts.length > 0) {
        messages.push({ role: "system", content: systemParts.join("\n\n") });
      }
      messages.push({ role: "user", content: options.userPrompt });

      const toolDefinitions: ToolDefinition[] = this.options.tools.list().map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      }));

      for (;;) {
        if (controller.signal.aborted) throw new RunAbortedError();
        if (hops >= maxHops) {
          emit({ type: "budget-exceeded", runId, budget: "max-hops", limit: maxHops, actual: hops });
          status = "max-hops";
          break;
        }
        emit({ type: "hop-start", runId, hop: hops + 1 });
        const request: ChatRequest = {
          messages,
          tools: toolDefinitions,
          signal: controller.signal,
        };
        const response = await this.options.model.chatForRole(options.role, request);
        hops += 1;
        totalTokens +=
          (response.usage?.inputTokens ?? 0) + (response.usage?.outputTokens ?? 0);
        finalText = response.text;
        messages.push({
          role: "assistant",
          content: response.text,
          toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        });
        emit({
          type: "assistant-message",
          runId,
          text: response.text,
          toolCalls: response.toolCalls,
        });

        if (budget.maxTokens !== undefined && totalTokens > budget.maxTokens) {
          emit({
            type: "budget-exceeded",
            runId,
            budget: "max-tokens",
            limit: budget.maxTokens,
            actual: totalTokens,
          });
          status = "token-budget-exceeded";
          break;
        }

        if (response.toolCalls.length === 0) {
          status = "completed";
          break;
        }

        for (let i = 0; i < response.toolCalls.length; i += 1) {
          const call = response.toolCalls[i];
          emit({ type: "tool-call-start", runId, call });
          const result = await this.executeCall(call, i, budget, options, controller);
          messages.push({
            role: "tool",
            content: result.output,
            toolCallId: call.id,
            name: call.name,
          });
          emit({
            type: "tool-call-result",
            runId,
            callId: call.id,
            output: result.output,
            isError: result.isError === true,
          });
          if (controller.signal.aborted) throw new RunAbortedError();
        }
      }
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        status = "aborted";
        emit({ type: "aborted", runId });
      } else {
        status = "error";
        error = errorMessage(err);
        emit({ type: "run-error", runId, error });
      }
    } finally {
      this.options.killSwitch?.unregister(runId);
      unlink();
      emit({ type: "run-complete", runId, status, hops, totalTokens });
    }

    return { runId, status, finalText, hops, totalTokens, messages, error };
  }

  private async executeCall(
    call: ToolCall,
    index: number,
    budget: AgentBudget,
    options: AgentRunOptions,
    controller: AbortController,
  ): Promise<ToolExecutionResult> {
    if (budget.maxToolCallsPerTurn !== undefined && index >= budget.maxToolCallsPerTurn) {
      return { output: "too many tool calls in one turn", isError: true };
    }
    if (controller.signal.aborted) throw new RunAbortedError();

    const tool = this.options.tools.get(call.name);
    if (!tool) {
      return { output: `Unknown tool: ${call.name}`, isError: true };
    }

    let input: unknown;
    try {
      input = JSON.parse(call.arguments);
    } catch {
      return { output: `Invalid JSON arguments for tool "${call.name}"`, isError: true };
    }

    if (tool.requiresApproval) {
      let approved = false;
      if (options.approvalHandler) {
        try {
          approved = await options.approvalHandler(call, tool);
        } catch {
          approved = false;
        }
      }
      if (!approved) {
        return { output: "Tool execution was not approved", isError: true };
      }
    }

    if (controller.signal.aborted) throw new RunAbortedError();
    try {
      return await tool.execute(input, {
        workspaceRoot: this.options.workspaceRoot,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) throw new RunAbortedError();
      return { output: errorMessage(err), isError: true };
    }
  }
}