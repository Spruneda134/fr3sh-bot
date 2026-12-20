import type { ApiMetricBucket } from "./types.js";

export interface ApiMetricRecorder {
  record(input: ApiMetricUpdate): Promise<void>;
  list(startAt: string, endAt: string): Promise<ApiMetricBucket[]>;
  purgeBefore(cutoff: string): Promise<number>;
}

export interface ApiMetricUpdate {
  service: ApiMetricBucket["service"];
  operation: string;
  success: boolean;
  status?: number;
  latencyMs: number;
  timeout?: boolean;
  rateLimited?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  mediaUploadCount?: number;
  mediaUploadSucceeded?: number;
  mediaUploadFailed?: number;
  usageOnly?: boolean;
  at?: string;
}

export function classifyHttpStatus(status?: number): "2xx" | "4xx" | "5xx" | "unknown" {
  if (!status) return "unknown";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "unknown";
}

export async function withApiMetrics<T>(
  recorder: ApiMetricRecorder,
  update: Omit<ApiMetricUpdate, "success" | "latencyMs" | "status" | "timeout">,
  operation: () => Promise<T>,
  getStatus?: (value: T) => number | undefined
): Promise<T> {
  const started = Date.now();
  let success = false;
  let status: number | undefined;
  let timeout = false;
  try {
    const value = await operation();
    success = true;
    status = getStatus?.(value);
    return value;
  } catch (error) {
    timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw error;
  } finally {
    try {
      await recorder.record({ ...update, success, status, timeout, latencyMs: Date.now() - started });
    } catch {
      // Telemetry must never interfere with the application operation.
    }
  }
}
