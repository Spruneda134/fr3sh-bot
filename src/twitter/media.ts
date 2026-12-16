const UPLOAD_URL = "https://api.x.com/2/media/upload";
const METADATA_URL = "https://api.x.com/2/media/metadata";

/** Documented limit for `tweet_image` uploads. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ALT_TEXT_LENGTH = 1000;
const DEFAULT_MEDIA_LIFETIME_SECONDS = 15 * 60;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type MediaFailureKind =
  | "invalid_image"
  | "invalid_alt_text"
  | "missing_scope"
  | "auth"
  | "forbidden"
  | "credits"
  | "rate_limited"
  | "rejected"
  | "invalid_response"
  | "processing_failed"
  | "timeout"
  | "temporary";

const PERMANENT_KINDS: ReadonlySet<MediaFailureKind> = new Set([
  "invalid_image", "invalid_alt_text", "missing_scope", "forbidden", "credits", "rejected", "processing_failed"
]);

export class MediaUploadError extends Error {
  constructor(
    readonly kind: MediaFailureKind,
    message: string,
    readonly status?: number,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "MediaUploadError";
  }

  /** True when retrying the same request cannot succeed without corrective action. */
  get permanent(): boolean {
    return PERMANENT_KINDS.has(this.kind);
  }
}

export interface UploadedMedia {
  mediaId: string;
  /** ISO time after which the media identifier can no longer be attached to a post. */
  expiresAt: string;
  bytes: number;
}

export interface MediaUploaderOptions {
  timeoutMs?: number;
  /** Total time spent waiting for X to finish processing before giving up. */
  processingTimeoutMs?: number;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
}

export function validatePngImage(image: Buffer): void {
  if (!Buffer.isBuffer(image) || image.length === 0) throw new MediaUploadError("invalid_image", "The graphic is empty.");
  if (image.length < PNG_SIGNATURE.length || !image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new MediaUploadError("invalid_image", "The graphic is not a PNG image.");
  }
  if (image.length > MAX_IMAGE_BYTES) {
    throw new MediaUploadError("invalid_image", `The graphic is ${image.length} bytes, above the ${MAX_IMAGE_BYTES}-byte X image limit.`);
  }
}

interface ProblemBody {
  type?: unknown;
  title?: unknown;
  detail?: unknown;
  missing_scopes?: unknown;
  errors?: unknown;
  message?: unknown;
}

async function readBody(response: Response): Promise<ProblemBody> {
  try {
    const body = await response.json() as unknown;
    return body && typeof body === "object" ? body as ProblemBody : {};
  } catch {
    return {};
  }
}

function retryAfter(response: Response): number | undefined {
  const explicit = Number(response.headers.get("retry-after"));
  if (Number.isFinite(explicit) && explicit > 0) return Math.ceil(explicit);
  const reset = Number(response.headers.get("x-rate-limit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(1, Math.ceil(reset - Date.now() / 1000));
  return undefined;
}

/** Maps a failed X media response to a safe error. Response bodies are never copied into messages. */
export async function mediaErrorFromResponse(response: Response, operation: string): Promise<MediaUploadError> {
  const status = response.status;
  const body = await readBody(response);
  const type = typeof body.type === "string" ? body.type : "";
  if (type.endsWith("/missing-scopes") || (Array.isArray(body.missing_scopes) && body.missing_scopes.length > 0)) {
    return new MediaUploadError("missing_scope", `X rejected ${operation}: the stored authorization lacks the media scope. Run npm run bot:auth.`, status);
  }
  if (type.endsWith("/credits-depleted") || type.endsWith("/spend-cap-reached") || type.endsWith("/usage-capped") || status === 402) {
    return new MediaUploadError("credits", `X rejected ${operation}: API credits or usage cap exhausted.`, status);
  }
  if (status === 429 || type.endsWith("/too-many-requests")) {
    return new MediaUploadError("rate_limited", `X rate limit reached during ${operation}.`, 429, retryAfter(response) ?? 900);
  }
  if (status === 401) return new MediaUploadError("auth", `X rejected the access token during ${operation}.`, status);
  if (status === 403) {
    return new MediaUploadError("forbidden", `X refused ${operation} (permissions, access tier or billing).`, status);
  }
  if (status >= 500 || status === 408) return new MediaUploadError("temporary", `X returned HTTP ${status} during ${operation}.`, status);
  return new MediaUploadError("rejected", `X rejected ${operation} with HTTP ${status}.`, status);
}

function networkError(error: unknown, operation: string): MediaUploadError {
  if (error instanceof MediaUploadError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return new MediaUploadError("timeout", `X ${operation} timed out.`);
  return new MediaUploadError("temporary", `X ${operation} could not be completed.`);
}

interface ProcessingInfo {
  state?: unknown;
  check_after_secs?: unknown;
}

interface UploadData {
  id?: unknown;
  expires_after_secs?: unknown;
  processing_info?: ProcessingInfo;
}

export class XMediaUploader {
  private readonly timeoutMs: number;
  private readonly processingTimeoutMs: number;
  private readonly now: () => Date;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(private readonly fetcher: typeof fetch = fetch, options: MediaUploaderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.processingTimeoutMs = options.processingTimeoutMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  }

  /**
   * Uploads one PNG and attaches its alt text. Creates no post: a successful upload only yields a media
   * identifier that expires if it is not attached. Throws MediaUploadError on any failure.
   */
  async upload(accessToken: string, image: Buffer, altText: string): Promise<UploadedMedia> {
    validatePngImage(image);
    const alt = altText.trim();
    if (!alt || [...alt].length > MAX_ALT_TEXT_LENGTH) {
      throw new MediaUploadError("invalid_alt_text", `Alt text must be 1-${MAX_ALT_TEXT_LENGTH} characters.`);
    }
    const startedAt = this.now().getTime();
    const data = await this.postUpload(accessToken, image);
    const mediaId = this.mediaId(data);
    await this.waitForProcessing(accessToken, mediaId, data.processing_info);
    await this.postMetadata(accessToken, mediaId, alt);
    const lifetime = typeof data.expires_after_secs === "number" && Number.isFinite(data.expires_after_secs) && data.expires_after_secs > 0
      ? data.expires_after_secs
      : DEFAULT_MEDIA_LIFETIME_SECONDS;
    return { mediaId, expiresAt: new Date(startedAt + lifetime * 1000).toISOString(), bytes: image.length };
  }

  private mediaId(data: UploadData): string {
    if (typeof data.id !== "string" || !/^[0-9]{1,19}$/u.test(data.id)) {
      throw new MediaUploadError("invalid_response", "X returned an invalid media identifier.");
    }
    return data.id;
  }

  private async postUpload(accessToken: string, image: Buffer): Promise<UploadData> {
    let response: Response;
    try {
      response = await this.fetcher(UPLOAD_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ media: image.toString("base64"), media_category: "tweet_image" }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw networkError(error, "media upload");
    }
    if (!response.ok) throw await mediaErrorFromResponse(response, "media upload");
    let payload: { data?: UploadData };
    try {
      payload = await response.json() as { data?: UploadData };
    } catch {
      throw new MediaUploadError("invalid_response", "X returned an unreadable media upload response.");
    }
    if (!payload || typeof payload !== "object" || !payload.data || typeof payload.data !== "object") {
      throw new MediaUploadError("invalid_response", "X returned a media upload response without data.");
    }
    return payload.data;
  }

  private async waitForProcessing(accessToken: string, mediaId: string, initial: ProcessingInfo | undefined): Promise<void> {
    let info = initial;
    const deadline = this.now().getTime() + this.processingTimeoutMs;
    while (info) {
      const state = info.state;
      if (state === "succeeded") return;
      if (state === "failed") throw new MediaUploadError("processing_failed", "X could not process the uploaded image.");
      if (state !== "pending" && state !== "in_progress") {
        throw new MediaUploadError("invalid_response", "X returned an unknown media processing state.");
      }
      const wait = Math.min(10, Math.max(1, typeof info.check_after_secs === "number" ? info.check_after_secs : 1)) * 1000;
      if (this.now().getTime() + wait > deadline) {
        throw new MediaUploadError("temporary", "X is still processing the uploaded image.");
      }
      await this.sleep(wait);
      info = await this.status(accessToken, mediaId);
    }
  }

  private async status(accessToken: string, mediaId: string): Promise<ProcessingInfo | undefined> {
    let response: Response;
    try {
      response = await this.fetcher(`${UPLOAD_URL}?command=STATUS&media_id=${encodeURIComponent(mediaId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw networkError(error, "media status check");
    }
    if (!response.ok) throw await mediaErrorFromResponse(response, "media status check");
    try {
      const payload = await response.json() as { data?: UploadData };
      return payload.data?.processing_info;
    } catch {
      throw new MediaUploadError("invalid_response", "X returned an unreadable media status response.");
    }
  }

  private async postMetadata(accessToken: string, mediaId: string, altText: string): Promise<void> {
    let response: Response;
    try {
      response = await this.fetcher(METADATA_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ id: mediaId, metadata: { alt_text: { text: altText } } }),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw networkError(error, "alt text submission");
    }
    if (!response.ok) throw await mediaErrorFromResponse(response, "alt text submission");
    try {
      const payload = await response.json() as { data?: { id?: unknown } };
      if (payload.data?.id !== undefined && payload.data.id !== mediaId) {
        throw new MediaUploadError("invalid_response", "X attached alt text to a different media identifier.");
      }
    } catch (error) {
      if (error instanceof MediaUploadError) throw error;
      throw new MediaUploadError("invalid_response", "X returned an unreadable alt text response.");
    }
  }
}
