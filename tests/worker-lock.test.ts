import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { acquireWorkerLock, LOCK_NAME, LOCK_STARTUP_TIMEOUT_MS, LOCK_TTL_SECONDS } from "../src/worker-lock.js";

describe("worker startup lock", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("acquires immediately when no worker holds the lock", async () => {
    const repository = new MemoryRepository();
    expect(await acquireWorkerLock(repository, "new", new AbortController().signal, logger)).toBe("acquired");
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }), "Worker lock acquired");
  });

  it("waits for the old worker to release its lock", async () => {
    vi.useFakeTimers();
    const repository = new MemoryRepository();
    await repository.acquireLock(LOCK_NAME, "old", LOCK_TTL_SECONDS);
    const result = acquireWorkerLock(repository, "new", new AbortController().signal, logger);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
    await repository.releaseLock(LOCK_NAME, "old");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await result).toBe("acquired");
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
  });

  it("recovers after the old lease naturally expires", async () => {
    vi.useFakeTimers();
    const repository = new MemoryRepository();
    await repository.acquireLock(LOCK_NAME, "old", LOCK_TTL_SECONDS);
    const result = acquireWorkerLock(repository, "new", new AbortController().signal, logger);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await result).toBe("acquired");
  });

  it("times out without replacing an actively renewed lock", async () => {
    vi.useFakeTimers();
    const repository = new MemoryRepository();
    await repository.acquireLock(LOCK_NAME, "old", LOCK_TTL_SECONDS);
    const renewal = setInterval(() => { void repository.acquireLock(LOCK_NAME, "old", LOCK_TTL_SECONDS); }, 30_000);
    const result = acquireWorkerLock(repository, "new", new AbortController().signal, logger);
    await vi.advanceTimersByTimeAsync(LOCK_STARTUP_TIMEOUT_MS);
    expect(await result).toBe("timeout");
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), "Worker lock startup timeout");
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
    clearInterval(renewal);
  });

  it("cancels the backoff immediately when shutting down", async () => {
    vi.useFakeTimers();
    const repository = new MemoryRepository();
    await repository.acquireLock(LOCK_NAME, "old", LOCK_TTL_SECONDS);
    const controller = new AbortController();
    const result = acquireWorkerLock(repository, "new", controller.signal, logger);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await result).toBe("stopped");
    expect(await repository.acquireLock(LOCK_NAME, "other", LOCK_TTL_SECONDS)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
