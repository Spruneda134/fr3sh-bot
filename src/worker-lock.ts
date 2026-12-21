import type { BotRepository } from "./database/repository.js";

export const LOCK_NAME = "fr3sh-bot-worker";
export const LOCK_TTL_SECONDS = 120;
export const LOCK_STARTUP_TIMEOUT_MS = 180_000;

export async function acquireWorkerLock(
  repository: Pick<BotRepository, "acquireLock">,
  workerId: string,
  signal: AbortSignal,
  logger: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
    error(fields: Record<string, unknown>, message: string): void;
  }
): Promise<"acquired" | "stopped" | "timeout"> {
  const deadline = Date.now() + LOCK_STARTUP_TIMEOUT_MS;
  let attempt = 0;
  let delayMs = 1_000;
  while (!signal.aborted) {
    attempt++;
    const acquired = await repository.acquireLock(LOCK_NAME, workerId, LOCK_TTL_SECONDS);
    if (acquired) {
      logger.info({ workerId, attempt }, "Worker lock acquired");
      return "acquired";
    }
    if (signal.aborted) return "stopped";
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      logger.error({ workerId, attempt, timeoutMs: LOCK_STARTUP_TIMEOUT_MS }, "Worker lock startup timeout");
      return "timeout";
    }
    const waitMs = Math.min(delayMs, remaining);
    logger.warn({ workerId, attempt, retryInMs: waitMs }, "Worker lock held by another worker; retrying");
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
    delayMs = Math.min(delayMs * 2, 10_000);
    if (!signal.aborted && Date.now() >= deadline) {
      logger.error({ workerId, attempt, timeoutMs: LOCK_STARTUP_TIMEOUT_MS }, "Worker lock startup timeout");
      return "timeout";
    }
  }
  return "stopped";
}
