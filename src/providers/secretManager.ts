import { isValidProviderId } from "./types";

/** Structural subset of vscode.SecretStorage so the manager is testable without VS Code. */
export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export class SecretManager {
  constructor(private readonly storage: SecretStorageLike) {}

  async setApiKey(providerId: string, apiKey: string): Promise<void> {
    const key = this.storageKey(providerId);
    if (!apiKey) throw new Error("API key must be a non-empty string");
    await this.storage.store(key, apiKey);
  }

  async getApiKey(providerId: string): Promise<string | undefined> {
    const value = await this.storage.get(this.storageKey(providerId));
    return value === "" ? undefined : value;
  }

  async deleteApiKey(providerId: string): Promise<void> {
    await this.storage.delete(this.storageKey(providerId));
  }

  async hasApiKey(providerId: string): Promise<boolean> {
    return (await this.getApiKey(providerId)) !== undefined;
  }

  private storageKey(providerId: string): string {
    if (!isValidProviderId(providerId)) {
      throw new Error(`Invalid provider id: "${providerId}"`);
    }
    return `easycode.provider.${providerId}.apiKey`;
  }
}