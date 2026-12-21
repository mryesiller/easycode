import { describe, expect, it } from "vitest";
import { KillSwitch, createRunId } from "../src/core/agent";

describe("createRunId", () => {
  it("generates unique ids", () => {
    const ids = new Set(Array.from({ length: 100 }, () => createRunId()));
    expect(ids.size).toBe(100);
  });
});

describe("KillSwitch", () => {
  it("registers runs and returns an AbortController", () => {
    const ks = new KillSwitch();
    const controller = ks.register("r1");
    expect(controller).toBeInstanceOf(AbortController);
    expect(controller.signal.aborted).toBe(false);
    expect(ks.activeRunIds()).toEqual(["r1"]);
  });

  it("accepts an externally created controller", () => {
    const ks = new KillSwitch();
    const controller = new AbortController();
    expect(ks.register("r1", controller)).toBe(controller);
    ks.abort("r1");
    expect(controller.signal.aborted).toBe(true);
  });

  it("rejects duplicate and empty run ids", () => {
    const ks = new KillSwitch();
    ks.register("r1");
    expect(() => ks.register("r1")).toThrowError(/already registered/);
    expect(() => ks.register("")).toThrowError(/non-empty/);
  });

  it("aborts a single run and reports its state", () => {
    const ks = new KillSwitch();
    const controller = ks.register("r1");
    expect(ks.isAborted("r1")).toBe(false);
    expect(ks.abort("r1")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(ks.isAborted("r1")).toBe(true);
    expect(ks.abort("r1")).toBe(false);
    expect(ks.activeRunIds()).toEqual([]);
    expect(ks.abort("unknown")).toBe(false);
    expect(ks.isAborted("unknown")).toBe(false);
  });

  it("abortAll aborts every active run and returns the count", () => {
    const ks = new KillSwitch();
    const c1 = ks.register("r1");
    const c2 = ks.register("r2");
    ks.register("r3");
    ks.abort("r3");
    expect(ks.abortAll()).toBe(2);
    expect(c1.signal.aborted).toBe(true);
    expect(c2.signal.aborted).toBe(true);
    expect(ks.abortAll()).toBe(0);
    expect(ks.activeRunIds()).toEqual([]);
  });

  it("unregisters runs", () => {
    const ks = new KillSwitch();
    ks.register("r1");
    expect(ks.unregister("r1")).toBe(true);
    expect(ks.unregister("r1")).toBe(false);
    expect(ks.activeRunIds()).toEqual([]);
    expect(ks.abort("r1")).toBe(false);
  });
});