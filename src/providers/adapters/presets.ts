import { ProviderConfig, ProviderKind } from "../types";

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  requiresApiKey: boolean;
  models: string[];
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    requiresApiKey: true,
    models: ["gpt-4o", "gpt-4o-mini"],
  },
  {
    id: "alibaba-token-plan",
    label: "Alibaba Token Plan (Bailian)",
    kind: "openai-compatible",
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    requiresApiKey: true,
    models: ["qwen3-coder-plus", "qwen3-max"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    requiresApiKey: true,
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "zai",
    label: "Z.ai (GLM)",
    kind: "openai-compatible",
    baseUrl: "https://api.z.ai/api/paas/v4",
    requiresApiKey: true,
    models: ["glm-4.6", "glm-4.5-air"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    requiresApiKey: true,
    models: ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4"],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    requiresApiKey: true,
    models: ["claude-sonnet-4-20250514", "claude-3-5-haiku-20241022"],
  },
  {
    id: "gemini",
    label: "Google Gemini",
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    requiresApiKey: true,
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    requiresApiKey: false,
    models: ["llama3.1"],
  },
  {
    id: "lmstudio",
    label: "LM Studio (local)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    requiresApiKey: false,
    models: [],
  },
  {
    id: "unsloth",
    label: "Unsloth (local OpenAI-compatible server)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:8000/v1",
    requiresApiKey: false,
    models: [],
  },
];

export function presetToConfig(preset: ProviderPreset): ProviderConfig {
  return {
    id: preset.id,
    kind: preset.kind,
    label: preset.label,
    baseUrl: preset.baseUrl,
    models: [...preset.models],
    requiresApiKey: preset.requiresApiKey,
  };
}