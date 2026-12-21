// Minimal vscode mock for unit tests. No real VS Code API is available here.

export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

export interface QuickPickItem {
  label: string;
  description?: string;
  detail?: string;
}

const configStore = new Map<string, unknown>();

export const workspace = {
  getConfiguration(_section?: string) {
    return {
      get<T>(key: string): T | undefined {
        return configStore.get(key) as T | undefined;
      },
      async update(key: string, value: unknown): Promise<void> {
        configStore.set(key, value);
      },
    };
  },
  onDidChangeConfiguration(_listener: (e: unknown) => void) {
    return { dispose(): void {} };
  },
};

export const window = {
  async showInformationMessage(_message: string): Promise<undefined> {
    return undefined;
  },
  async showWarningMessage(_message: string): Promise<undefined> {
    return undefined;
  },
  async showErrorMessage(_message: string): Promise<undefined> {
    return undefined;
  },
  async showQuickPick(
    _items: readonly QuickPickItem[] | readonly string[],
    _options?: unknown,
  ): Promise<undefined> {
    return undefined;
  },
  async showInputBox(_options?: unknown): Promise<undefined> {
    return undefined;
  },
};

export const commands = {
  registerCommand(_command: string, _callback: (...args: unknown[]) => unknown) {
    return { dispose(): void {} };
  },
};

export class Disposable {
  constructor(private readonly callOnDispose: () => void) {}
  dispose(): void {
    this.callOnDispose();
  }
}

export function __resetConfigStore(): void {
  configStore.clear();
}