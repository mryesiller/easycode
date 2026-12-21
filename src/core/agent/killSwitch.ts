import { randomUUID } from "node:crypto";

export function createRunId(): string {
  return `run-${randomUUID()}`;
}

export class KillSwitch {
  private readonly controllers = new Map<string, AbortController>();

  register(runId: string, controller?: AbortController): AbortController {
    if (!runId) throw new Error("Run id must be a non-empty string");
    if (this.controllers.has(runId)) {
      throw new Error(`Run "${runId}" is already registered`);
    }
    const effective = controller ?? new AbortController();
    this.controllers.set(runId, effective);
    return effective;
  }

  unregister(runId: string): boolean {
    return this.controllers.delete(runId);
  }

  abort(runId: string): boolean {
    const controller = this.controllers.get(runId);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  abortAll(): number {
    let count = 0;
    for (const controller of this.controllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort();
        count += 1;
      }
    }
    return count;
  }

  activeRunIds(): string[] {
    return [...this.controllers.entries()]
      .filter(([, controller]) => !controller.signal.aborted)
      .map(([runId]) => runId);
  }

  isAborted(runId: string): boolean {
    return this.controllers.get(runId)?.signal.aborted ?? false;
  }
}