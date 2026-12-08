import { afterEach, describe, expect, it, vi } from "vitest";
import type { BilibiliClient } from "../src/bili/client.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { TrackerScheduler } from "../src/tracker/scheduler.js";

describe("scheduler external backoff", () => {
  const appDb = createDatabase(":memory:");
  const config = loadConfig({});
  const fetchStatusByUids = vi.fn(async () => new Map());
  const scheduler = (random = () => 0.5) => new TrackerScheduler({
    appDb, config, biliClient: { fetchStatusByUids } as unknown as BilibiliClient, random,
  });

  afterEach(() => {
    vi.useRealTimers();
    fetchStatusByUids.mockReset();
    fetchStatusByUids.mockResolvedValue(new Map());
  });

  it("raises the interval immediately and never lowers a larger backoff", () => {
    const tracker = scheduler();
    tracker.requestBackoff(300_000);
    expect(tracker.getStatus().currentIntervalMs).toBe(300_000);
    tracker.requestBackoff(500_000);
    tracker.requestBackoff(300_000);
    expect(tracker.getStatus().currentIntervalMs).toBe(500_000);
  });

  it("reschedules the waiting poll and resumes the normal cycle after success", async () => {
    vi.useFakeTimers();
    const tracker = scheduler();
    tracker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(1);
    tracker.requestBackoff(300_000);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(2);
    expect(tracker.getStatus().currentIntervalMs).toBe(config.pollIntervalMs);
    await vi.advanceTimersByTimeAsync(config.pollIntervalMs);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(3);
    await tracker.stop();
  });

  it("preserves a backoff requested during an in-flight poll", async () => {
    vi.useFakeTimers();
    let resolve!: (value: Map<never, never>) => void;
    fetchStatusByUids.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const tracker = scheduler();
    tracker.start();
    tracker.requestBackoff(300_000);
    resolve(new Map());
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getStatus().currentIntervalMs).toBe(300_000);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(2);
    expect(tracker.getStatus().currentIntervalMs).toBe(config.pollIntervalMs);
    await tracker.stop();
  });

  it("does not shorten the cooldown with negative jitter or an early successful poll", async () => {
    vi.useFakeTimers();
    const tracker = scheduler(() => 0);
    tracker.start();
    await vi.advanceTimersByTimeAsync(0);
    tracker.requestBackoff(300_000);
    await tracker.pollOnce();
    expect(tracker.getStatus().currentIntervalMs).toBe(300_000);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(3);
    expect(tracker.getStatus().currentIntervalMs).toBe(config.pollIntervalMs);
    await tracker.stop();
  });

  it("reschedules an existing timer when backoff is requested during a manual poll", async () => {
    vi.useFakeTimers();
    const tracker = scheduler(() => 0);
    tracker.start();
    await vi.advanceTimersByTimeAsync(0);
    let resolve!: (value: Map<never, never>) => void;
    fetchStatusByUids.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const manualPoll = tracker.pollOnce();
    tracker.requestBackoff(300_000);
    resolve(new Map());
    await manualPoll;
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(3);
    expect(tracker.getStatus().currentIntervalMs).toBe(config.pollIntervalMs);
    await tracker.stop();
  });

  it("honors the deadline when backoff is requested during the scheduled poll", async () => {
    vi.useFakeTimers();
    let resolve!: (value: Map<never, never>) => void;
    fetchStatusByUids.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const tracker = scheduler(() => 0);
    tracker.start();
    tracker.requestBackoff(300_000);
    resolve(new Map());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchStatusByUids).toHaveBeenCalledTimes(2);
    await tracker.stop();
  });
});
