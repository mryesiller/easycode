# easycode

Project-based multi-agent coding inside VS Code. Connect several AI providers and API keys, let role-based agents talk to each other, run parallel swarm subagents, and manage split terminals from one panel.

> Status: early setup. No features are implemented yet.

## Planned features

1. **Project-based agent team** — roles such as architect, coder and reviewer hand off tasks over a shared message bus, with loop limits (`maxHops`).
2. **Swarm subagents** — the lead agent splits large work into parallel workers and merges the results.
3. **Multi-terminal management** — split (2 or 4 pane) terminals bound to agents, with live status and a kill switch.
4. **Bring your own model** — assign any provider, model and fallback per agent: OpenAI-compatible APIs, Anthropic, Gemini and local servers (Ollama, LM Studio). Keys stay in VS Code `SecretStorage`.
5. **Project memory and rules** — `AGENTS.md`, `.agents/rules/*.md` and local project memory are loaded into each agent's context.

The first version (MVP) uses a built-in, API-based agent engine. A bridge to external CLI agents is planned for a later phase.

## Development

Requirements: Node.js and pnpm.

```bash
pnpm install
pnpm run compile
```

Then open this folder in VS Code and press `F5` to launch the Extension Development Host.

## License

[MIT](./LICENSE) © 2026 Göksel Yeşiller
