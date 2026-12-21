import { ProviderRegistry } from "./types";
import { createOpenAiCompatibleAdapter } from "./adapters/openAiCompatible";
import { createAnthropicAdapter } from "./adapters/anthropic";
import { createGeminiAdapter } from "./adapters/gemini";

export * from "./types";
export * from "./secretManager";
export * from "./providerRouter";
export * from "./adapters/openAiCompatible";
export * from "./adapters/anthropic";
export * from "./adapters/gemini";
export * from "./adapters/presets";

export function registerBuiltInProviders(registry: ProviderRegistry): void {
  registry.register("openai-compatible", createOpenAiCompatibleAdapter);
  registry.register("anthropic", createAnthropicAdapter);
  registry.register("gemini", createGeminiAdapter);
}