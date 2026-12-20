import type { Env } from "../config/env.js";
import { createProductionRepository } from "../database/factory.js";
import { IncidentManager } from "./incident-manager.js";
import { boundedFetch, instrumentSupabaseFetch } from "./instrument-fetch.js";
import type { ApiMetricUpdate } from "./metrics.js";

type Logger = { warn(fields: Record<string, unknown>, message: string): void };

export class MetricDispatcher {
  private readonly queue: ApiMetricUpdate[] = [];
  private draining?: Promise<void>;
  private closed = false;
  private dropped = 0;

  constructor(
    private readonly manager: Pick<IncidentManager, "recordMetric">,
    private readonly logger: Logger,
    private readonly capacity = 256
  ) {}

  readonly record = (metric: ApiMetricUpdate): void => {
    if (this.closed) return;
    if (this.queue.length >= this.capacity) {
      this.dropped++;
      if (this.dropped === 1 || this.dropped % 100 === 0) {
        this.logger.warn({ dropped: this.dropped }, "Telemetry queue is full; metrics were dropped");
      }
      return;
    }
    this.queue.push(metric);
    this.startDrain();
  };

  private startDrain(): void {
    if (this.draining) return;
    this.draining = this.drain().then(() => {
      this.draining = undefined;
      if (this.queue.length) this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const metric = this.queue.shift();
      if (!metric) continue;
      try {
        await this.manager.recordMetric(metric);
      } catch (error) {
        this.logger.warn({ errorType: error instanceof Error ? error.name : "unknown" }, "Telemetry evaluation failed");
      }
    }
  }

  async flush(): Promise<void> {
    while (this.draining) await this.draining;
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.queue.length) {
      this.logger.warn({ dropped: this.queue.length }, "Discarding queued telemetry during shutdown");
      this.queue.length = 0;
    }
    await this.flush();
  }
}

export function createObservabilityRuntime(
  env: Env,
  options: { fetcher?: typeof fetch; logger: Logger; now?: () => Date }
) {
  const rawFetch = options.fetcher ?? fetch;
  const operationalRepository = createProductionRepository(env, boundedFetch(rawFetch, 10_000));
  const operationalEnv = {
    ...env,
    NOTIFICATIONS_ENABLED: env.NOTIFICATIONS_ENABLED && env.NODE_ENV === "production" && !env.DRY_RUN
  };
  const incidentManager = env.OBSERVABILITY_ENABLED
    ? new IncidentManager(operationalRepository, operationalEnv, { logger: options.logger, now: options.now })
    : undefined;
  const dispatcher = incidentManager ? new MetricDispatcher(incidentManager, options.logger) : undefined;
  const metricSink = dispatcher?.record;
  const supabaseFetcher = instrumentSupabaseFetch(rawFetch, metricSink);
  const repository = createProductionRepository(env, supabaseFetcher);
  return { repository, operationalRepository, operationalEnv, incidentManager, dispatcher, metricSink, supabaseFetcher };
}
