export interface HeartbeatResult { ok: boolean; status?: number; ambiguous?: boolean }

export interface WorkerHeartbeatProgress {
  lockOwned: boolean;
  lastLockConfirmedAt: number;
  lastQueueCycleAt?: number;
  queueStartedAt?: number;
  pollStartedAt?: number;
  stopping: boolean;
}

export interface ExternalHeartbeatOptions {
  url: string;
  enabled: boolean;
  production: boolean;
  dryRun: boolean;
  intervalSeconds: number;
  queueIntervalSeconds: number;
  fetcher?: typeof fetch;
  now?: () => number;
  logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

export class ExternalHeartbeatMonitor {
  private timer?: NodeJS.Timeout;
  private activeRequest?: AbortController;
  private stopped = false;

  constructor(private readonly options: ExternalHeartbeatOptions) {}

  start(getProgress: () => WorkerHeartbeatProgress): void {
    if (this.timer || !this.options.enabled || !this.options.production || this.options.dryRun || !this.options.url) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick(getProgress()).catch(() => undefined);
    }, this.options.intervalSeconds * 1000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.activeRequest?.abort();
    this.activeRequest = undefined;
  }

  async tick(progress: WorkerHeartbeatProgress): Promise<boolean> {
    if (this.activeRequest || this.stopped || !this.options.enabled || !this.options.production || this.options.dryRun || !this.options.url || progress.stopping) return false;
    const now = this.options.now?.() ?? Date.now();
    const queueGraceMs = Math.max(60_000, this.options.queueIntervalSeconds * 3_000);
    const queueProgressing = progress.lastQueueCycleAt !== undefined
      && now - progress.lastQueueCycleAt <= queueGraceMs
      && (!progress.queueStartedAt || now - progress.queueStartedAt <= 120_000);
    const pollProgressing = !progress.pollStartedAt || now - progress.pollStartedAt <= 120_000;
    const lockFresh = progress.lockOwned && now - progress.lastLockConfirmedAt <= 60_000;
    if (!queueProgressing || !pollProgressing || !lockFresh) return false;
    const controller = new AbortController();
    this.activeRequest = controller;
    const result = await sendHealthchecksHeartbeat(this.options.url, this.options.fetcher, 10_000, controller.signal);
    if (this.activeRequest === controller) this.activeRequest = undefined;
    if (this.stopped) return false;
    if (!result.ok) this.options.logger?.warn({ status: result.status }, "External heartbeat delivery failed");
    return result.ok;
  }
}

export async function sendHealthchecksHeartbeat(
  pingUrl: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 10_000,
  externalSignal?: AbortSignal
): Promise<HeartbeatResult> {
  if (!pingUrl) return { ok: false };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  externalSignal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetcher(pingUrl, { method: "GET", signal: controller.signal });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, ambiguous: true };
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", abort);
  }
}
