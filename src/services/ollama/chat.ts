/**
 * Client-safe streaming chat. Talks ONLY to the in-app proxy (`/api/chat`),
 * which forwards to the local Ollama daemon and streams NDJSON straight back.
 */

import type {
  ApiError,
  ChatRequest,
  GenerationStats,
  OllamaChatChunk,
  StreamHandlers,
} from "@/types";
import { API_BASE, REQUEST_TIMEOUT_MS } from "./config";
import { OllamaServiceError } from "./client";

const NS_PER_MS = 1e6;
const NS_PER_S = 1e9;

/** Map Ollama's final (done) chunk into the app's display stats. */
function toStats(chunk: OllamaChatChunk): GenerationStats {
  const stats: GenerationStats = {};
  if (typeof chunk.total_duration === "number")
    stats.totalDurationMs = chunk.total_duration / NS_PER_MS;
  if (typeof chunk.load_duration === "number")
    stats.loadDurationMs = chunk.load_duration / NS_PER_MS;
  if (typeof chunk.prompt_eval_count === "number")
    stats.promptEvalCount = chunk.prompt_eval_count;
  if (typeof chunk.eval_count === "number") stats.evalCount = chunk.eval_count;
  if (
    typeof chunk.eval_count === "number" &&
    typeof chunk.eval_duration === "number" &&
    chunk.eval_duration > 0
  ) {
    stats.tokensPerSecond = chunk.eval_count / (chunk.eval_duration / NS_PER_S);
  }
  return stats;
}

/** True for the AbortError raised when the caller's signal fires. */
function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

/**
 * POST the chat request to the proxy and open the upstream NDJSON stream.
 * Retries the INITIAL connect once on network error (before any tokens). Throws
 * on failure so the caller can decide whether to retry the connection.
 */
async function openStream(
  req: ChatRequest,
  signal: AbortSignal,
): Promise<Response> {
  // Bound only the initial connection by a timeout; once streaming begins the
  // body can take as long as the model needs.
  const connectController = new AbortController();
  const onAbort = () => connectController.abort();
  if (signal.aborted) connectController.abort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => connectController.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_BASE}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      signal: connectController.signal,
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as Partial<ApiError>;
      if (body.error) message = body.error;
    } catch {
      // Non-JSON error body; keep the status-based message.
    }
    // Tag with the HTTP status so the caller can avoid retrying a deterministic
    // 4xx/5xx (only transient network errors deserve a second attempt).
    throw new OllamaServiceError(message, response.status);
  }
  if (!response.body) {
    throw new OllamaServiceError("Empty response from server.");
  }
  return response;
}

/**
 * Stream a chat completion through the proxy.
 *
 * - Calls `onToken` for each chunk's `message.content`.
 * - Calls `onDone(stats)` when the terminal `done` chunk arrives (or the stream
 *   ends cleanly without one).
 * - Calls `onError(message)` on connect/parse/transport failure.
 * - Retries the INITIAL connection once on a network error (no tokens yet).
 * - Never throws on abort — stops cleanly when `signal` fires.
 */
export async function streamChat(
  req: ChatRequest,
  handlers: StreamHandlers,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;

  // --- Initial connection (retried once on network error) ---
  let response: Response;
  try {
    try {
      response = await openStream(req, signal);
    } catch (err) {
      if (isAbortError(err) || signal.aborted) return;
      // Only retry transient network failures. A response with a non-ok HTTP
      // status (tagged with `status`) is deterministic — retrying just doubles
      // the request, so let it fall through to onError.
      if (err instanceof OllamaServiceError && typeof err.status === "number") {
        throw err;
      }
      // Retry the connection exactly once on the initial network failure.
      response = await openStream(req, signal);
    }
  } catch (err) {
    if (isAbortError(err) || signal.aborted) return;
    handlers.onError(
      err instanceof Error ? err.message : "Failed to reach Ollama.",
    );
    return;
  }

  // --- Read + parse the NDJSON stream ---
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let doneStats: GenerationStats | undefined;
  let sawDone = false;

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let chunk: OllamaChatChunk;
    try {
      chunk = JSON.parse(trimmed) as OllamaChatChunk;
    } catch {
      // Skip malformed/partial lines defensively.
      return;
    }
    const content = chunk.message?.content ?? "";
    if (content) handlers.onToken(content);
    if (chunk.done) {
      sawDone = true;
      doneStats = toStats(chunk);
    }
  };

  // Abort the body read if the caller cancels mid-stream.
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        handleLine(line);
      }
    }
    // If the caller aborted, stop cleanly — don't flush a stray post-abort token.
    if (signal.aborted) return;
    // Flush any trailing buffered line (stream may end without a newline).
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);

    handlers.onDone(sawDone ? doneStats : undefined);
  } catch (err) {
    if (isAbortError(err) || signal.aborted) return;
    handlers.onError(
      err instanceof Error ? err.message : "The stream was interrupted.",
    );
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
