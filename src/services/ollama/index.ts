/**
 * Public surface of the client-safe Ollama service. Components and stores
 * import from here; everything talks to the in-app proxy under `/api`.
 */

export { streamChat } from "./chat";
export { listModels, checkHealth } from "./models";
export {
  API_BASE,
  REQUEST_TIMEOUT_MS,
  MODEL_LABELS,
  KNOWN_CONTEXT_LENGTHS,
  toModelInfo,
} from "./config";
export { OllamaServiceError } from "./client";
