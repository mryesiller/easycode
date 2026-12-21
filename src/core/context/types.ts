export type RuleScope = "root" | "agents-rules" | "custom";

export interface RuleDocument {
  id: string;
  sourcePath: string;
  relativePath: string;
  scope: RuleScope;
  content: string;
  order: number;
  truncated?: boolean;
}

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun" | "unknown";

export interface GitInfo {
  isRepo: boolean;
  branch?: string;
  headSha?: string;
  isDirty?: boolean;
}

export interface EnvironmentInfo {
  os: string;
  arch: string;
  nodeVersion: string;
  shell?: string;
  workspaceRoot: string;
  packageManager: PackageManager;
  git: GitInfo;
}

export interface ContextContribution {
  id: string;
  title: string;
  content: string;
}

export interface ProjectContext {
  environment: EnvironmentInfo;
  rules: RuleDocument[];
  extraSections: ContextContribution[];
  renderedSystemPrompt: string;
  collectedAt: Date;
}

export interface ContextCollectInput {
  workspaceRoot: string;
  environment: EnvironmentInfo;
}

/** Extension point: external (open-core) modules contribute context without touching core. */
export interface ContextProvider {
  id: string;
  order?: number;
  collect(
    input: ContextCollectInput,
  ): Promise<ContextContribution | undefined> | ContextContribution | undefined;
}

export interface ContextRegistry {
  register(provider: ContextProvider): void;
  unregister(id: string): boolean;
  list(): ContextProvider[];
}

export class ContextRegistryImpl implements ContextRegistry {
  private readonly providers = new Map<string, ContextProvider>();

  register(provider: ContextProvider): void {
    if (!provider.id) throw new Error("Context provider id must be a non-empty string");
    this.providers.set(provider.id, provider);
  }

  unregister(id: string): boolean {
    return this.providers.delete(id);
  }

  list(): ContextProvider[] {
    return [...this.providers.values()].sort((a, b) => {
      const byOrder = (a.order ?? 0) - (b.order ?? 0);
      if (byOrder !== 0) return byOrder;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
}