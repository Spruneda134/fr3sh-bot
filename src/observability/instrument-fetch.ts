import type { ApiMetricUpdate } from "./metrics.js";

export type MetricSink = (metric: ApiMetricUpdate) => Promise<void> | void;

const SUPABASE_TELEMETRY_RPCS = new Set([
  "bot_record_api_metric", "bot_get_api_metrics", "bot_purge_api_metrics",
  "bot_save_worker_health", "bot_get_worker_health",
  "bot_upsert_incident", "bot_resolve_incident", "bot_resolve_incident_with_recovery", "bot_get_incidents", "bot_get_incident",
  "bot_enqueue_notification", "bot_claim_notification", "bot_complete_notification",
  "bot_fail_notification", "bot_get_notifications"
]);

export function boundedFetch(fetcher: typeof fetch, timeoutMs: number): typeof fetch {
  return (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetcher(input, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
}

export function instrumentFetch(
  fetcher: typeof fetch,
  sink: MetricSink | undefined,
  service: ApiMetricUpdate["service"],
  operation: string | ((input: RequestInfo | URL) => string),
  timeoutMs = 30_000
): typeof fetch {
  if (!sink) return fetcher;
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const started = Date.now();
    let success = false;
    let status: number | undefined;
    let timeout = false;
    const operationName = typeof operation === "string" ? operation : operation(input);
    try {
      const requestInit = { ...init };
      if (!requestInit.signal) requestInit.signal = AbortSignal.timeout(timeoutMs);
      const response = await fetcher(input, requestInit);
      status = response.status;
      success = response.ok;
      return response;
    } catch (error) {
      timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw error;
    } finally {
      try {
        void Promise.resolve(sink({
          service,
          operation: operationName,
          success,
          status,
          timeout,
          rateLimited: status === 429,
          latencyMs: Date.now() - started,
          ...(service === "x_media" && operationName === "media.upload" ? {
            mediaUploadCount: 1,
            mediaUploadSucceeded: success ? 1 : 0,
            mediaUploadFailed: success ? 0 : 1
          } : {}),
          at: new Date().toISOString()
        })).catch(() => undefined);
      } catch {
        // Telemetry persistence must not change provider behavior.
      }
    }
  };
}

export function instrumentSupabaseFetch(
  fetcher: typeof fetch,
  sink: MetricSink | undefined,
  timeoutMs = 10_000
): typeof fetch {
  const instrumented = instrumentFetch(fetcher, sink, "supabase", input => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const segments = url.pathname.split("/").filter(Boolean);
    const rpcIndex = segments.lastIndexOf("rpc");
    return rpcIndex >= 0
      ? `rpc.${segments[rpcIndex + 1] ?? "unknown"}`
      : `rest.${segments[segments.length - 1] ?? "unknown"}`;
  }, timeoutMs);
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const segments = url.pathname.split("/").filter(Boolean);
    const rpcIndex = segments.lastIndexOf("rpc");
    if (rpcIndex >= 0 && SUPABASE_TELEMETRY_RPCS.has(segments[rpcIndex + 1] ?? "")) {
      return fetcher(input, init);
    }
    return instrumented(input, init);
  };
}
