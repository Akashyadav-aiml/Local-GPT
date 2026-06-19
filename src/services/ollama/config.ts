/**
 * Client-safe configuration for the Ollama service.
 *
 * NOTE: This module is imported by client code. It MUST NOT read server-side
 * environment variables or talk to the Ollama daemon directly — all traffic
 * goes through the Next.js proxy under {@link API_BASE}. Server env (the real
 * OLLAMA_BASE_URL / timeout) lives only in the proxy route handlers.
 */

import { resolveVision } from "@/lib/model-capabilities";
import type { ModelInfo, OllamaTag } from "@/types";

/** Base path of the in-app proxy. The client never hits :11434 directly. */
export const API_BASE = "/api";

/** Default timeout for one-shot GETs (models/health) and the initial chat connect. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Pretty labels keyed by a lowercase model-name prefix. The longest matching
 * prefix wins so e.g. "deepseek-r1" beats a hypothetical "deepseek".
 */
export const MODEL_LABELS: Readonly<Record<string, string>> = {
  "llama3": "Llama 3",
  "qwen": "Qwen",
  "deepseek-r1": "DeepSeek R1",
  "mistral": "Mistral",
  "gemma": "Gemma",
};

/** Best-effort context windows keyed by the same lowercase name prefixes. */
export const KNOWN_CONTEXT_LENGTHS: Readonly<Record<string, number>> = {
  "llama3": 8192,
  "qwen": 32768,
  "deepseek-r1": 65536,
  "mistral": 32768,
  "gemma": 8192,
};

/** Strip the ":tag" suffix from a full Ollama tag to get the base name. */
function baseName(fullTag: string): string {
  const colon = fullTag.indexOf(":");
  return colon === -1 ? fullTag : fullTag.slice(0, colon);
}

/** Capitalize the first character of a base name as a label fallback. */
function capitalize(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Find the value in a prefix-keyed map whose key is the longest case-insensitive
 * prefix of `name`. Returns undefined when nothing matches.
 */
function matchByPrefix<T>(
  name: string,
  map: Readonly<Record<string, T>>,
): T | undefined {
  const lower = name.toLowerCase();
  let bestKey: string | undefined;
  for (const key of Object.keys(map)) {
    if (lower.startsWith(key) && (bestKey === undefined || key.length > bestKey.length)) {
      bestKey = key;
    }
  }
  return bestKey === undefined ? undefined : map[bestKey];
}

/**
 * Map a raw Ollama tag to the app's {@link ModelInfo}, picking the best
 * label/context by longest name-prefix match and falling back to a capitalized
 * base name. A tag returned by /api/tags is, by definition, installed locally,
 * so status is "available".
 */
export function toModelInfo(tag: OllamaTag): ModelInfo {
  const id = tag.name;
  const name = baseName(id);
  const label = matchByPrefix(name, MODEL_LABELS) ?? capitalize(name);
  const contextLength = matchByPrefix(name, KNOWN_CONTEXT_LENGTHS);

  const info: ModelInfo = {
    id,
    name,
    label,
    sizeBytes: tag.size,
    status: "available",
    vision: resolveVision(id, tag.capabilities),
  };
  if (contextLength !== undefined) info.contextLength = contextLength;
  if (tag.details?.family) info.family = tag.details.family;
  if (tag.details?.parameter_size) info.parameterSize = tag.details.parameter_size;
  return info;
}
