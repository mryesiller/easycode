import { describe, expect, it } from "vitest";
import { SecretManager, SecretStorageLike } from "../src/providers";

class FakeSecretStorage implements SecretStorageLike {
  readonly values = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

describe("SecretManager", () => {
  it("stores keys under the easycode namespace", async () => {
    const storage = new FakeSecretStorage();
    const manager = new SecretManager(storage);
    await manager.setApiKey("openai", "unit-test-value");
    expect([...storage.values.keys()]).toEqual(["easycode.provider.openai.apiKey"]);
  });

  it("set/get/has/delete round-trip", async () => {
    const storage = new FakeSecretStorage();
    const manager = new SecretManager(storage);
    expect(await manager.hasApiKey("deepseek")).toBe(false);
    expect(await manager.getApiKey("deepseek")).toBeUndefined();

    await manager.setApiKey("deepseek", "unit-test-value");
    expect(await manager.hasApiKey("deepseek")).toBe(true);
    expect(await manager.getApiKey("deepseek")).toBe("unit-test-value");

    await manager.deleteApiKey("deepseek");
    expect(await manager.hasApiKey("deepseek")).toBe(false);
    expect(await manager.getApiKey("deepseek")).toBeUndefined();
  });

  it("keeps providers isolated from each other", async () => {
    const manager = new SecretManager(new FakeSecretStorage());
    await manager.setApiKey("a", "value-a");
    await manager.setApiKey("b", "value-b");
    expect(await manager.getApiKey("a")).toBe("value-a");
    expect(await manager.getApiKey("b")).toBe("value-b");
    await manager.deleteApiKey("a");
    expect(await manager.getApiKey("b")).toBe("value-b");
  });

  it("rejects invalid provider ids", async () => {
    const manager = new SecretManager(new FakeSecretStorage());
    for (const id of ["", "a b", "../evil", "a/b", "a\\b", ".leading"]) {
      await expect(manager.setApiKey(id, "x")).rejects.toThrow(/Invalid provider id/);
      await expect(manager.getApiKey(id)).rejects.toThrow(/Invalid provider id/);
      await expect(manager.hasApiKey(id)).rejects.toThrow(/Invalid provider id/);
      await expect(manager.deleteApiKey(id)).rejects.toThrow(/Invalid provider id/);
    }
  });

  it("rejects empty API keys", async () => {
    const manager = new SecretManager(new FakeSecretStorage());
    await expect(manager.setApiKey("openai", "")).rejects.toThrow(/non-empty/);
  });
});