import {
  ContextContribution,
  ContextRegistry,
  EnvironmentInfo,
  ProjectContext,
  RuleDocument,
} from "./types";
import { RulesLoaderOptions, loadRules } from "./rulesLoader";
import { EnvironmentDetectorOptions, detectEnvironment } from "./environmentDetector";

export interface BuildProjectContextOptions {
  workspaceRoot: string;
  registry?: ContextRegistry;
  rulesOptions?: RulesLoaderOptions;
  detectorOptions?: EnvironmentDetectorOptions;
  now?: () => Date;
}

export function renderSystemPrompt(
  environment: EnvironmentInfo,
  rules: RuleDocument[],
  extraSections: ContextContribution[],
): string {
  const envLines = [
    `- OS: ${environment.os}`,
    `- Architecture: ${environment.arch}`,
    `- Node: ${environment.nodeVersion}`,
  ];
  if (environment.shell) envLines.push(`- Shell: ${environment.shell}`);
  envLines.push(`- Package manager: ${environment.packageManager}`);
  if (environment.git.isRepo) {
    envLines.push(`- Git branch: ${environment.git.branch ?? "(detached)"}`);
    if (environment.git.headSha) envLines.push(`- Git commit: ${environment.git.headSha}`);
    if (environment.git.isDirty !== undefined) {
      envLines.push(`- Working tree: ${environment.git.isDirty ? "dirty" : "clean"}`);
    }
  } else {
    envLines.push("- Git: not a repository");
  }

  const sections = [`## Environment\n${envLines.join("\n")}`];
  const ruleBlocks = rules.map((rule) => `### ${rule.relativePath}\n${rule.content}`);
  sections.push(
    `## Project rules\n${ruleBlocks.length > 0 ? ruleBlocks.join("\n\n") : "No project rules found."}`,
  );
  for (const section of extraSections) {
    sections.push(`## ${section.title}\n${section.content}`);
  }
  return (
    "You are easycode, a coding agent working inside VS Code.\n\n" +
    sections.join("\n\n") +
    "\n"
  );
}

export async function buildProjectContext(
  options: BuildProjectContextOptions,
): Promise<ProjectContext> {
  const { workspaceRoot } = options;
  const environment = await detectEnvironment(workspaceRoot, options.detectorOptions);
  const rules = await loadRules(workspaceRoot, options.rulesOptions);

  const extraSections: ContextContribution[] = [];
  for (const provider of options.registry?.list() ?? []) {
    try {
      const contribution = await provider.collect({ workspaceRoot, environment });
      if (contribution) extraSections.push(contribution);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      extraSections.push({
        id: `error:${provider.id}`,
        title: `Context provider "${provider.id}" failed`,
        content: `Skipped: ${message}`,
      });
    }
  }

  return {
    environment,
    rules,
    extraSections,
    renderedSystemPrompt: renderSystemPrompt(environment, rules, extraSections),
    collectedAt: (options.now ?? (() => new Date()))(),
  };
}