import { SecretManager } from "./secretManager";
import {
  AdapterContext,
  ChatRequest,
  ChatResponse,
  ConnectionTestResult,
  ModelRef,
  PROVIDER_KINDS,
  ProviderConfig,
  ProviderError,
  ProviderErrorKind,
  ProviderKind,
  ProviderRegistry,
  RoleModelAssignment,
  isValidProviderId,
  toProviderError,
} from "./types";

/** Structural subset of vscode.WorkspaceConfiguration. */
export interface WorkspaceConfigurationLike {
  get<T>(section: string): T | undefined;
}

export interface ChatAttempt {
  providerId: string;
  model: string;
  ok: boolean;
  errorKind?: ProviderErrorKind;
  status?: number;
  message?: string;
}

export class ProviderRouteError extends ProviderError {
  readonly attempts: readonly ChatAttempt[];

  constructor(message: string, attempts: ChatAttempt[]) {
    super({
      message,
      providerId: attempts[attempts.length - 1]?.providerId ?? "unknown",
      kind: "unknown",
      retryable: false,
    });
    this.name = "ProviderRouteError";
    this.attempts = attempts;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseProviderConfigs(raw: unknown): ProviderConfig[] {
  if (!Array.isArray(raw)) {
    throw new Error("easycode.providers must be an array");
  }
  return raw.map((entry: unknown, i: number): ProviderConfig => {
    const where = `easycode.providers[${i}]`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    const { id, kind, label, baseUrl, models, requiresApiKey, headers, enabled } = entry;
    if (typeof id !== "string" || !isValidProviderId(id)) {
      throw new Error(`${where}: invalid provider id`);
    }
    if (typeof kind !== "string" || !(PROVIDER_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`${where}: kind must be one of ${PROVIDER_KINDS.join(", ")}`);
    }
    if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) {
      throw new Error(`${where}: baseUrl must be a non-empty string`);
    }
    if (!Array.isArray(models) || models.some((m: unknown) => typeof m !== "string")) {
      throw new Error(`${where}: models must be an array of strings`);
    }
    if (typeof requiresApiKey !== "boolean") {
      throw new Error(`${where}: requiresApiKey must be a boolean`);
    }
    if (headers !== undefined) {
      if (!isRecord(headers) || Object.values(headers).some((v) => typeof v !== "string")) {
        throw new Error(`${where}: headers must be an object with string values`);
      }
    }
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw new Error(`${where}: enabled must be a boolean`);
    }
    const config: ProviderConfig = {
      id,
      kind: kind as ProviderKind,
      label: typeof label === "string" && label.length > 0 ? label : id,
      baseUrl,
      models: models as string[],
      requiresApiKey,
    };
    if (headers !== undefined) config.headers = headers as Record<string, string>;
    if (enabled !== undefined) config.enabled = enabled;
    return config;
  });
}

function parseModelRef(raw: unknown, where: string): ModelRef {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  const { providerId, model } = raw;
  if (typeof providerId !== "string" || !isValidProviderId(providerId)) {
    throw new Error(`${where}: invalid providerId`);
  }
  if (typeof model !== "string" || model.length === 0) {
    throw new Error(`${where}: model must be a non-empty string`);
  }
  return { providerId, model };
}

export function parseRoleAssignments(raw: unknown): RoleModelAssignment[] {
  if (!isRecord(raw)) {
    throw new Error("easycode.roles must be an object mapping role names to assignments");
  }
  return Object.entries(raw).map(([role, value]) => {
    const where = `easycode.roles["${role}"]`;
    if (!isRecord(value)) throw new Error(`${where} must be an object`);
    const primary = parseModelRef(value.primary, `${where}.primary`);
    let fallbacks: ModelRef[] = [];
    if (value.fallbacks !== undefined) {
      if (!Array.isArray(value.fallbacks)) {
        throw new Error(`${where}.fallbacks must be an array`);
      }
      fallbacks = value.fallbacks.map((f: unknown, i: number) =>
        parseModelRef(f, `${where}.fallbacks[${i}]`),
      );
    }
    return { role, primary, fallbacks };
  });
}

export interface ProviderRouterOptions {
  registry: ProviderRegistry;
  secrets: SecretManager;
}

export class ProviderRouter {
  private providers = new Map<string, ProviderConfig>();
  private roles = new Map<string, RoleModelAssignment>();
  private attemptsLog: ChatAttempt[] = [];

  constructor(private readonly options: ProviderRouterOptions) {}

  setProviders(configs: ProviderConfig[]): void {
    this.providers = new Map(configs.map((c) => [c.id, c]));
  }

  setRoleAssignments(assignments: RoleModelAssignment[]): void {
    this.roles = new Map(assignments.map((a) => [a.role, a]));
  }

  loadFromSettings(cfg: WorkspaceConfigurationLike): void {
    const providers = parseProviderConfigs(cfg.get<unknown>("providers") ?? []);
    const roles = parseRoleAssignments(cfg.get<unknown>("roles") ?? {});
    this.setProviders(providers);
    this.setRoleAssignments(roles);
  }

  listProviders(): ProviderConfig[] {
    return [...this.providers.values()];
  }

  getProvider(providerId: string): ProviderConfig | undefined {
    return this.providers.get(providerId);
  }

  resolveForRole(role: string): ModelRef[] {
    const assignment = this.roles.get(role);
    if (!assignment) {
      throw new Error(`No model assignment configured for role "${role}"`);
    }
    return [assignment.primary, ...assignment.fallbacks];
  }

  get lastAttempts(): readonly ChatAttempt[] {
    return this.attemptsLog;
  }

  async chatForRole(role: string, request: ChatRequest): Promise<ChatResponse> {
    const refs = this.resolveForRole(role);
    const attempts: ChatAttempt[] = [];
    this.attemptsLog = attempts;
    for (const ref of refs) {
      const config = this.providers.get(ref.providerId);
      if (!config || config.enabled === false) {
        attempts.push({
          providerId: ref.providerId,
          model: ref.model,
          ok: false,
          errorKind: "config",
          message: config ? "Provider disabled" : "Unknown provider",
        });
        continue;
      }
      let adapter;
      try {
        adapter = this.options.registry.createAdapter(config);
      } catch (err) {
        const pe = toProviderError(err, config.id);
        attempts.push({
          providerId: config.id,
          model: ref.model,
          ok: false,
          errorKind: pe.kind,
          message: pe.message,
        });
        continue;
      }
      const apiKey = await this.options.secrets.getApiKey(config.id);
      const ctx: AdapterContext = { config, apiKey };
      try {
        const response = await adapter.chat({ ...request, model: ref.model }, ctx);
        attempts.push({ providerId: config.id, model: ref.model, ok: true });
        return response;
      } catch (err) {
        const pe = toProviderError(err, config.id);
        attempts.push({
          providerId: config.id,
          model: ref.model,
          ok: false,
          errorKind: pe.kind,
          status: pe.status,
          message: pe.message,
        });
        if (!pe.retryable) throw pe;
      }
    }
    throw new ProviderRouteError(
      `All providers failed for role "${role}" (${attempts.length} attempt(s))`,
      attempts,
    );
  }

  async testProvider(providerId: string): Promise<ConnectionTestResult> {
    const config = this.providers.get(providerId);
    if (!config) {
      return { ok: false, latencyMs: 0, message: `Unknown provider "${providerId}"` };
    }
    const started = Date.now();
    try {
      const adapter = this.options.registry.createAdapter(config);
      const apiKey = await this.options.secrets.getApiKey(config.id);
      return await adapter.testConnection({ config, apiKey });
    } catch (err) {
      const pe = toProviderError(err, config.id);
      return { ok: false, latencyMs: Date.now() - started, message: pe.message };
    }
  }
}