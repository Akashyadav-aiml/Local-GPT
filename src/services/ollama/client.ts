/**
 * Client-safe low-level fetch helpers used by the Ollama service.
 *
 * These run in the browser and only ever target the in-app proxy. They add a
 * timeout (linked to any caller-supplied AbortSignal) and a tiny retry wrapper
 * for idempotent GETs.
 */

/** A network/timeout/HTTP error with a human-readable message for the UI. */
export class OllamaServiceError extends Error {
  /** Set when the failure was an HTTP response (vs. a transport/network error). */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "OllamaServiceError";
    this.status = status;
  }
}

/** True for the AbortError raised when a signal fires (vs. our own timeout). */
function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/**
 * fetch() with a timeout. Aborts after `timeoutMs`, and also propagates an
 * external `signal` (e.g. a user-initiated cancel) so either source can abort
 * the request. On timeout/network failure throws {@link OllamaServiceError};
 * an external abort re-throws the original AbortError so callers can detect it.
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const external = init.signal ?? null;

  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", () => controller.abort(), { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    // If the caller's own signal fired, surface the original abort.
    if (external?.aborted) throw err;
    if (isAbortError(err)) {
      throw new OllamaServiceError(
        `Request timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
    }
    const message = err instanceof Error ? err.message : "Network error";
    throw new OllamaServiceError(message);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run an idempotent async operation, retrying on network errors only. Used for
 * GETs (models/health). Aborts and timeouts are NOT retried.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    try {
      return await fn();
    } catch (err) {
      // Do not retry if the caller deliberately aborted.
      if (isAbortError(err)) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new OllamaServiceError("Request failed");
}
