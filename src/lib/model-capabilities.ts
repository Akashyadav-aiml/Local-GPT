/**
 * Model capability system (client-safe).
 *
 * A model accepts image input ("vision") when Ollama reports the "vision"
 * capability for it OR its name belongs to a known vision family. Image data
 * must NEVER be sent to a text-only model, so this is the single source of truth
 * the composer, the model selector, and the chat store all consult.
 */

import type { ModelInfo } from "@/types";

/** Minimal capability descriptor for a model. */
export type ModelCapability = {
  name: string;
  vision: boolean;
};

/**
 * Lowercase substrings that identify vision-capable model families. The product
 * explicitly enables image upload for llava / gemma3 / qwen2.5vl; the remaining
 * entries cover common aliases and older Ollama builds that don't report a
 * "vision" capability in /api/tags.
 */
export const VISION_MODEL_PATTERNS: readonly string[] = [
  "llava",
  "gemma3",
  "qwen2.5vl",
  "qwen2.5-vl",
  "qwen2-vl",
  "llama3.2-vision",
  "llama3.2vision",
  "moondream",
  "bakllava",
  "minicpm-v",
  "vision",
];

/** True if a model name/tag belongs to a known vision family. */
export function isVisionModelName(name: string): boolean {
  const lower = name.toLowerCase();
  return VISION_MODEL_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Resolve whether a model supports image input. Ollama's reported "vision"
 * capability wins; otherwise we fall back to the known-name allowlist.
 */
export function resolveVision(name: string, capabilities?: string[]): boolean {
  if (Array.isArray(capabilities) && capabilities.includes("vision")) {
    return true;
  }
  return isVisionModelName(name);
}

/** True if the given model (already resolved by the service) accepts images. */
export function modelSupportsVision(model: ModelInfo | undefined): boolean {
  if (!model) return false;
  if (model.vision === true) return true;
  // Defensive fallback in case `vision` wasn't resolved at mapping time.
  return isVisionModelName(model.id) || isVisionModelName(model.name);
}

/** Build a {@link ModelCapability} descriptor from a resolved model. */
export function toModelCapability(model: ModelInfo): ModelCapability {
  return { name: model.name, vision: modelSupportsVision(model) };
}
