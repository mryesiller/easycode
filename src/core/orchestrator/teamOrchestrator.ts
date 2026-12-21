import { randomUUID } from "node:crypto";
import { ToolCall } from "../../providers/types";
import { ProjectContext } from "../context/types";
import {
  AgentEvent,
  AgentLoop,
  AgentModelClient,
  AgentTool,
  KillSwitch,
  ToolRegistry,
} from "../agent";
import {
  AgentEventBus,
  AgentMessage,
  AgentProfile,
  DEFAULT_MAX_CONVERSATION_HOPS,
  TeamConfig,
  TeamRunResult,
  TeamRunStatus,
} from "./types";
import { extractMentions } from "./eventBus";

export interface TeamOrchestratorOptions {
  model: AgentModelClient;
  tools: ToolRegistry;
  killSwitch?: KillSwitch;
  eventBus: AgentEventBus;
  workspaceRoot: string;
  now?: () => Date;
  idFactory?: () => string;
}

export interface TeamRunOptions {
  team: TeamConfig;
  prompt: string;
  targetAgentId?: string;
  projectContext?: ProjectContext;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  approvalHandler?: (call: ToolCall, tool: AgentTool) => Promise<boolean>;
}

/** Read-only view exposing only the agent's allowed tools; everything else is invisible. */
class FilteredToolRegistry implements ToolRegistry {
  constructor(
    private readonly source: ToolRegistry,
    private readonly allowed: ReadonlySet<string>,
  ) {}

  register(): void {
    throw new Error("Cannot register tools on a filtered agent tool view");
  }

  unregister(): boolean {
    return false;
  }

  get(name: string): AgentTool | undefined {
    return this.allowed.has(name) ? this.source.get(name) : undefined;
  }

  has(name: string): boolean {
    return this.allowed.has(name) && this.source.has(name);
  }

  list(): AgentTool[] {
    return this.source.list().filter((tool) => this.allowed.has(tool.name));
  }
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

export class TeamOrchestrator {
  constructor(private readonly options: TeamOrchestratorOptions) {}

  async run(options: TeamRunOptions): Promise<TeamRunResult> {
    const conversationId = this.nextId("conv");
    const now = this.options.now ?? ((): Date => new Date());
    const messages: AgentMessage[] = [];
    let status: TeamRunStatus = "error";
    let error: string | undefined;
    let hops = 0;
    let totalTokens = 0;
    let finalText = "";

    const controller = new AbortController();
    const conversationRunId = this.nextId("team");
    const unlink = linkSignal(controller, options.signal);
    // Registering the whole conversation makes abortAll stop handoffs too, not just the active run.
    this.options.killSwitch?.register(conversationRunId, controller);

    const enabled = options.team.agents.filter((agent) => agent.enabled !== false);
    const enabledIds = enabled.map((agent) => agent.id);
    const maxConversationHops =
      options.team.maxConversationHops ?? DEFAULT_MAX_CONVERSATION_HOPS;

    const makeMessage = (
      from: string,
      to: string,
      content: string,
      mentions: string[],
      hop: number,
    ): AgentMessage => ({
      id: this.nextId("msg"),
      conversationId,
      from,
      to,
      content,
      mentions,
      hop,
      timestamp: now().toISOString(),
    });
    const publish = (message: AgentMessage): void => {
      messages.push(message);
      this.options.eventBus.publish(message);
    };

    try {
      const targetId = options.targetAgentId ?? options.team.defaultAgentId ?? enabled[0]?.id;
      if (!targetId) throw new Error("Team has no enabled agents");
      const target = options.team.agents.find((agent) => agent.id === targetId);
      if (!target) throw new Error(`Unknown target agent "${targetId}"`);
      if (target.enabled === false) throw new Error(`Target agent "${targetId}" is disabled`);

      this.options.eventBus.publishControl({
        type: "team-run-start",
        conversationId,
        targetAgentId: target.id,
      });
      publish(makeMessage("user", target.id, options.prompt, extractMentions(options.prompt, enabledIds), 0));

      let current: AgentProfile = target;
      let promptForAgent = options.prompt;
      for (;;) {
        if (controller.signal.aborted) {
          status = "aborted";
          break;
        }

        const others = enabled.filter((agent) => agent.id !== current.id);
        const teamNote =
          others.length > 0
            ? `\n\nOther enabled agents: ${others.map((a) => `@${a.id} (${a.role})`).join(", ")}. ` +
              "Address an agent with @id to hand off the conversation."
            : "";
        const tools = current.allowedTools
          ? new FilteredToolRegistry(this.options.tools, new Set(current.allowedTools))
          : this.options.tools;

        const loop = new AgentLoop({
          model: this.options.model,
          tools,
          killSwitch: this.options.killSwitch,
          workspaceRoot: this.options.workspaceRoot,
        });
        const result = await loop.run({
          role: current.id,
          userPrompt: promptForAgent,
          systemPrompt: current.systemPrompt + teamNote,
          projectContext: options.projectContext,
          budget: { maxHops: current.maxHops, maxTokens: current.maxTokens },
          signal: controller.signal,
          onEvent: options.onEvent,
          approvalHandler: options.approvalHandler,
        });
        totalTokens += result.totalTokens;
        finalText = result.finalText;
        if (result.status !== "completed") {
          status = result.status;
          error = result.error;
          break;
        }

        const mentions = extractMentions(result.finalText, enabledIds);
        const nextAgentId = mentions.find((id) => id !== current.id);
        publish(makeMessage(current.id, nextAgentId ?? "user", result.finalText, mentions, hops));

        if (!nextAgentId) {
          status = "completed";
          break;
        }
        if (hops + 1 > maxConversationHops) {
          status = "max-conversation-hops";
          break;
        }
        const next = enabled.find((agent) => agent.id === nextAgentId);
        if (!next) {
          status = "completed";
          break;
        }
        hops += 1;
        this.options.eventBus.publishControl({
          type: "team-handoff",
          conversationId,
          from: current.id,
          to: next.id,
          hop: hops,
        });
        promptForAgent = `Message from @${current.id} (${current.name}):\n\n${result.finalText}`;
        current = next;
      }
    } catch (err) {
      if (controller.signal.aborted) {
        status = "aborted";
      } else {
        status = "error";
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      this.options.killSwitch?.unregister(conversationRunId);
      unlink();
    }

    const result: TeamRunResult = {
      status,
      conversationId,
      hops,
      messages,
      finalText,
      totalTokens,
      error,
    };
    try {
      this.options.eventBus.publishControl({
        type: "team-run-complete",
        conversationId,
        status,
      });
    } catch {
      // Control listeners must never break the result.
    }
    return result;
  }

  private nextId(prefix: string): string {
    return this.options.idFactory ? this.options.idFactory() : `${prefix}-${randomUUID()}`;
  }
}