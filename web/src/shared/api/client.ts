// One fetch wrapper for all three portals. Every failure becomes an
// ApiError that says whether retrying can help, so screens can offer
// "Try again" for outages and a fix-it message for validation errors.

export const API_BASE: string =
  (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, "") ?? "http://localhost:8000";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** True when the same request could succeed later (network, 5xx, 429). */
  readonly recoverable: boolean;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.recoverable = status === 0 || status === 429 || status >= 500;
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const OFFLINE_MESSAGE =
  "Can't reach ClaimDesk right now. Check your connection — nothing you entered has been lost.";

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  let resp: Response;
  try {
    resp = await fetch(API_BASE + path, { method: opts.method ?? "GET", headers, body, signal: opts.signal });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(OFFLINE_MESSAGE, 0, "network");
  }
  const data = (await resp.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  if (!resp.ok) {
    const fallback = resp.status >= 500
      ? "ClaimDesk hit a problem on our side. Please try again in a moment."
      : "That request didn't go through.";
    throw new ApiError(data.error?.message || fallback, resp.status, data.error?.code || `http_${resp.status}`);
  }
  return data as T;
}

/** Raw-bytes upload with progress (fetch can't report upload progress). */
export function uploadBytes<T>(
  path: string,
  file: Blob,
  opts: { headers?: Record<string, string>; onProgress?: (fraction: number) => void } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", API_BASE + path);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    for (const [k, v] of Object.entries(opts.headers ?? {})) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(OFFLINE_MESSAGE, 0, "network"));
    xhr.onload = () => {
      let data: { error?: { code?: string; message?: string } } = {};
      try { data = JSON.parse(xhr.responseText || "{}"); } catch { /* keep empty */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        opts.onProgress?.(1);
        resolve(data as T);
      } else {
        reject(new ApiError(data.error?.message || "Upload failed.", xhr.status, data.error?.code || `http_${xhr.status}`));
      }
    };
    xhr.send(file);
  });
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return "Something went wrong.";
}

export function isRecoverable(e: unknown): boolean {
  return e instanceof ApiError ? e.recoverable : true;
}
