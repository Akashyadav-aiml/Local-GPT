/**
 * Client-safe model + health queries. Both hit the in-app proxy only.
 */

import type {
  ApiError,
  HealthStatus,
  ModelInfo,
  OllamaTagsResponse,
} from "@/types";
import { API_BASE, REQUEST_TIMEOUT_MS, toModelInfo } from "./config";
import { fetchWithTimeout, withRetry, OllamaServiceError } from "./client";

/** Read an {error} payload from a non-ok proxy response, with a fallback. */
async function errorFromResponse(
  response: Response,
  fallback: string,
): Promise<string> {
  try {
    const body = (await response.json()) as Partial<ApiError>;
    if (body.error) return body.error;
  } catch {
    // ignore non-JSON bodies
  }
  return fallback;
}

/**
 * List locally-installed models via the proxy (`/api/models` -> `/api/tags`).
 * Every returned tag maps to an "available" {@link ModelInfo}. Retries once on
 * a transient network error.
 */
export async function listModels(): Promise<ModelInfo[]> {
  const response = await withRetry(
    () =>
      fetchWithTimeout(
        `${API_BASE}/models`,
        { method: "GET", headers: { Accept: "application/json" } },
        REQUEST_TIMEOUT_MS,
      ),
    2,
  );

  if (!response.ok) {
    throw new OllamaServiceError(
      await errorFromResponse(response, `Failed to load models (${response.status}).`),
    );
  }

  const data = (await response.json()) as Partial<OllamaTagsResponse>;
  const models = Array.isArray(data.models) ? data.models : [];
  return models.map(toModelInfo);
}

/**
 * Check daemon health via the proxy (`/api/health`). The proxy always returns
 * 200 with {status}; any failure on our side resolves to "offline".
 */
export async function checkHealth(): Promise<HealthStatus> {
  try {
    const response = await fetchWithTimeout(
      `${API_BASE}/health`,
      { method: "GET", headers: { Accept: "application/json" } },
      REQUEST_TIMEOUT_MS,
    );
    if (!response.ok) return "offline";
    const data = (await response.json()) as { status?: HealthStatus };
    return data.status === "online" ? "online" : "offline";
  } catch {
    return "offline";
  }
}
