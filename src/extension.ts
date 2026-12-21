import * as vscode from "vscode";
import {
  PROVIDER_KINDS,
  PROVIDER_PRESETS,
  ProviderConfig,
  ProviderKind,
  ProviderRegistryImpl,
  ProviderRouter,
  SecretManager,
  isValidProviderId,
  registerBuiltInProviders,
} from "./providers";
import { ContextRegistry, ContextRegistryImpl, buildProjectContext } from "./core/context";
import { KillSwitch } from "./core/agent";
import { DEFAULT_MAX_CONVERSATION_HOPS, defaultTeam, loadTeam } from "./core/orchestrator";

let activeKillSwitch: KillSwitch | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const killSwitch = new KillSwitch();
  activeKillSwitch = killSwitch;
  const registry = new ProviderRegistryImpl();
  registerBuiltInProviders(registry);
  const secrets = new SecretManager(context.secrets);
  const router = new ProviderRouter({ registry, secrets });
  const contextRegistry = new ContextRegistryImpl();
  const output = vscode.window.createOutputChannel("easycode");

  const reloadSettings = (): void => {
    try {
      router.loadFromSettings(vscode.workspace.getConfiguration("easycode"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showWarningMessage(`easycode: invalid configuration — ${message}`);
    }
  };
  reloadSettings();

  context.subscriptions.push(
    output,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("easycode")) reloadSettings();
    }),
    vscode.commands.registerCommand("easycode.configureProvider", () =>
      configureProvider(secrets),
    ),
    vscode.commands.registerCommand("easycode.testProvider", () => testProvider(router)),
    vscode.commands.registerCommand("easycode.showStatus", () => showStatus(router, secrets)),
    vscode.commands.registerCommand("easycode.inspectContext", () =>
      inspectContext(contextRegistry, output),
    ),
    vscode.commands.registerCommand("easycode.listAgents", () => listAgents(output)),
    vscode.commands.registerCommand("easycode.killAllAgents", () => {
      const stopped = killSwitch.abortAll();
      void vscode.window.showInformationMessage(`easycode: stopped ${stopped} agent run(s).`);
    }),
  );
}

export function deactivate(): void {
  activeKillSwitch?.abortAll();
  activeKillSwitch = undefined;
}

interface ProviderDraft {
  id: string;
  kind: ProviderKind;
  label: string;
  defaultBaseUrl: string;
  defaultModels: string;
  requiresApiKey: boolean;
}

async function pickDraft(): Promise<ProviderDraft | undefined> {
  const items: vscode.QuickPickItem[] = PROVIDER_PRESETS.map((p) => ({
    label: p.label,
    description: p.id,
    detail: `${p.kind} — ${p.baseUrl}`,
  }));
  items.push({
    label: "Custom provider…",
    description: "custom",
    detail: "Define your own OpenAI-compatible, Anthropic or Gemini endpoint",
  });
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: "Select a provider preset",
  });
  if (!pick) return undefined;

  if (pick.description !== "custom") {
    const preset = PROVIDER_PRESETS.find((p) => p.id === pick.description);
    if (!preset) return undefined;
    return {
      id: preset.id,
      kind: preset.kind,
      label: preset.label,
      defaultBaseUrl: preset.baseUrl,
      defaultModels: preset.models.join(", "),
      requiresApiKey: preset.requiresApiKey,
    };
  }

  const id = await vscode.window.showInputBox({
    prompt: "Provider id (letters, digits, dot, dash, underscore)",
    validateInput: (v) => (isValidProviderId(v) ? undefined : "Invalid provider id"),
  });
  if (!id) return undefined;
  const kind = await vscode.window.showQuickPick([...PROVIDER_KINDS], {
    placeHolder: "Provider API kind",
  });
  if (!kind) return undefined;
  const label = await vscode.window.showInputBox({
    prompt: "Display label",
    value: id,
  });
  if (label === undefined) return undefined;
  const requiresKey = await vscode.window.showQuickPick(["Yes", "No"], {
    placeHolder: "Does this provider require an API key?",
  });
  if (!requiresKey) return undefined;
  return {
    id,
    kind: kind as ProviderKind,
    label: label || id,
    defaultBaseUrl: "",
    defaultModels: "",
    requiresApiKey: requiresKey === "Yes",
  };
}

async function configureProvider(secrets: SecretManager): Promise<void> {
  const draft = await pickDraft();
  if (!draft) return;

  const baseUrl = await vscode.window.showInputBox({
    prompt: "Base URL",
    value: draft.defaultBaseUrl,
    validateInput: (v) =>
      /^https?:\/\/\S+/.test(v.trim()) ? undefined : "Enter an http(s) URL",
  });
  if (baseUrl === undefined) return;
  const modelsInput = await vscode.window.showInputBox({
    prompt: "Model ids (comma-separated)",
    value: draft.defaultModels,
  });
  if (modelsInput === undefined) return;
  const models = modelsInput
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  const apiKey = await vscode.window.showInputBox({
    prompt: draft.requiresApiKey
      ? "API key (stored in VS Code SecretStorage, never in settings)"
      : "API key (optional; stored in SecretStorage, leave empty to skip)",
    password: true,
    ignoreFocusOut: true,
  });
  if (apiKey === undefined) return;

  const config: ProviderConfig = {
    id: draft.id,
    kind: draft.kind,
    label: draft.label,
    baseUrl: baseUrl.trim(),
    models,
    requiresApiKey: draft.requiresApiKey,
  };

  const cfg = vscode.workspace.getConfiguration("easycode");
  const existingRaw = cfg.get<unknown>("providers");
  const existing = Array.isArray(existingRaw) ? existingRaw : [];
  const next = [
    ...existing.filter(
      (p: unknown) =>
        !(typeof p === "object" && p !== null && (p as { id?: unknown }).id === draft.id),
    ),
    config,
  ];
  await cfg.update("providers", next, vscode.ConfigurationTarget.Global);

  if (apiKey) {
    await secrets.setApiKey(draft.id, apiKey);
  }
  const keyNote = apiKey
    ? " (API key stored securely)"
    : draft.requiresApiKey
      ? " — no API key stored yet"
      : "";
  void vscode.window.showInformationMessage(
    `easycode: provider "${draft.label}" saved${keyNote}.`,
  );
}

async function testProvider(router: ProviderRouter): Promise<void> {
  const providers = router.listProviders();
  if (providers.length === 0) {
    void vscode.window.showInformationMessage(
      "easycode: no providers configured. Run 'easycode: Configure Provider' first.",
    );
    return;
  }
  const pick = await vscode.window.showQuickPick(
    providers.map((p) => ({ label: p.label, description: p.id })),
    { placeHolder: "Select a provider to test" },
  );
  if (!pick) return;
  const result = await router.testProvider(pick.description);
  if (result.ok) {
    void vscode.window.showInformationMessage(
      `easycode: ${pick.label} OK (${result.latencyMs} ms) — ${result.message}`,
    );
  } else {
    void vscode.window.showErrorMessage(
      `easycode: ${pick.label} connection failed — ${result.message}`,
    );
  }
}

async function showStatus(router: ProviderRouter, secrets: SecretManager): Promise<void> {
  const providers = router.listProviders();
  if (providers.length === 0) {
    void vscode.window.showInformationMessage(
      "easycode: no providers configured. Run 'easycode: Configure Provider' first.",
    );
    return;
  }
  const items: vscode.QuickPickItem[] = [];
  for (const p of providers) {
    const keyStored = await secrets.hasApiKey(p.id);
    items.push({
      label: `${p.label} (${p.id})`,
      description: `${p.kind}${p.enabled === false ? " — disabled" : ""}`,
      detail: keyStored
        ? "API key stored in SecretStorage"
        : p.requiresApiKey
          ? "No API key stored"
          : "No API key required",
    });
  }
  await vscode.window.showQuickPick(items, {
    placeHolder: "Configured providers (API keys are never shown)",
  });
}

async function inspectContext(
  registry: ContextRegistry,
  output: vscode.OutputChannel,
): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showInformationMessage(
      "easycode: open a workspace folder to inspect its project context.",
    );
    return;
  }
  try {
    const ctx = await buildProjectContext({ workspaceRoot: folder.uri.fsPath, registry });
    const { environment } = ctx;
    const git = environment.git;
    const gitLine = git.isRepo
      ? `branch ${git.branch ?? "(detached)"}${git.headSha ? ` @ ${git.headSha}` : ""}`
      : "not a repository";
    const lines = [
      `easycode context inspection — ${environment.workspaceRoot}`,
      `OS: ${environment.os} (${environment.arch})`,
      `Node: ${environment.nodeVersion}`,
      `Shell: ${environment.shell ?? "(unknown)"}`,
      `Package manager: ${environment.packageManager}`,
      `Git: ${gitLine}`,
      `Rules (${ctx.rules.length}):`,
      ...ctx.rules.map(
        (r) =>
          `  ${r.relativePath} — ${r.content.length} chars${r.truncated ? " (truncated)" : ""}`,
      ),
      `Extra sections: ${ctx.extraSections.length}`,
      `Rendered system prompt: ${ctx.renderedSystemPrompt.length} chars`,
    ];
    output.clear();
    for (const line of lines) output.appendLine(line);
    output.show(true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`easycode: context inspection failed — ${message}`);
  }
}

async function listAgents(output: vscode.OutputChannel): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  try {
    const loaded = folder
      ? await loadTeam(folder.uri.fsPath)
      : { team: defaultTeam(), source: "default" as const, warnings: [] };
    const { team, source, warnings } = loaded;
    const defaultAgentId =
      team.defaultAgentId ?? team.agents.find((a) => a.enabled !== false)?.id ?? "(none)";
    const lines = [
      "easycode project agents",
      `Source: ${source}${folder ? "" : " (no workspace folder open; built-in defaults)"}`,
      `Default agent: ${defaultAgentId}`,
      `Max conversation hops: ${team.maxConversationHops ?? DEFAULT_MAX_CONVERSATION_HOPS}`,
      ...warnings.map((w) => `Warning: ${w}`),
      `Agents (${team.agents.length}):`,
    ];
    for (const agent of team.agents) {
      const model = agent.model ? `${agent.model.providerId}/${agent.model.model}` : "(settings)";
      const fallbacks =
        agent.fallbacks && agent.fallbacks.length > 0
          ? agent.fallbacks.map((f) => `${f.providerId}/${f.model}`).join(", ")
          : "(none)";
      const allowedTools =
        agent.allowedTools && agent.allowedTools.length > 0
          ? agent.allowedTools.join(", ")
          : "(all)";
      lines.push(
        `  ${agent.id} — ${agent.name}`,
        `    role: ${agent.role}`,
        `    model: ${model}`,
        `    fallbacks: ${fallbacks}`,
        `    allowedTools: ${allowedTools}`,
        `    enabled: ${agent.enabled !== false}`,
      );
    }
    output.clear();
    for (const line of lines) output.appendLine(line);
    output.show(true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    output.clear();
    output.appendLine(`easycode: failed to load project agents — ${message}`);
    output.show(true);
    void vscode.window.showErrorMessage(`easycode: failed to load project agents — ${message}`);
  }
}