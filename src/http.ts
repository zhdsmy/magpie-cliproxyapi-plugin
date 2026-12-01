import { SIGNAL_MAX_AGE_MS, SIGNAL_MAX_FUTURE_MS } from "./constants.ts";

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJSON(text: string): unknown {
  return JSON.parse(text);
}

export async function readJSON(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new TypeError("Response body is null");
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error("CPA response exceeds size limit");
    text += decoder.decode(chunk, { stream: true });
  }
  return parseJSON(text + decoder.decode());
}

export class UsageError extends Error {
  declare permanent: boolean;
  declare stale: boolean;
  declare upstreamStatus?: number;
  declare retryAfter?: number;

  constructor(
    message: string,
    { permanent = false, stale = true }: { permanent?: boolean; stale?: boolean } = {},
  ) {
    super(message);
    this.permanent = permanent;
    this.stale = stale;
  }
}

export function isPermanentError(error: unknown): boolean {
  return error instanceof UsageError ? error.permanent : isObject(error) && Boolean(error.permanent);
}

export function getUpstreamStatus(error: unknown): number | undefined {
  if (error instanceof UsageError) return error.upstreamStatus;
  return isObject(error) && typeof error.upstreamStatus === "number" ? error.upstreamStatus : undefined;
}

export function getRetryAfter(error: unknown): number | undefined {
  if (error instanceof UsageError) return error.retryAfter;
  return isObject(error) && typeof error.retryAfter === "number" ? error.retryAfter : undefined;
}

export function within<T>(promise: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    if (signal.aborted) aborted();
  });
}

export function optionalTime(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function parseSignalMap(
  quota: unknown,
  now: number,
): { signals: Map<string, string>; observedAt: number } | undefined {
  if (!isObject(quota)) return;
  const observedAt = typeof quota.observed_at === "string" ? Date.parse(quota.observed_at) : NaN;
  if (!Number.isFinite(observedAt) || now - observedAt > SIGNAL_MAX_AGE_MS || observedAt - now > SIGNAL_MAX_FUTURE_MS) {
    return;
  }
  if (!isObject(quota.signals)) return;
  const signals = new Map<string, string>();
  for (const [key, value] of Object.entries(quota.signals)) {
    if (typeof value === "string") signals.set(key.toLowerCase(), value.trim());
  }
  return { signals, observedAt };
}
