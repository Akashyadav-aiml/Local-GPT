/**
 * Shared domain types — the single source of truth for the whole app.
 *
 * This is a LOCAL-FIRST, single-user app with no auth. Chats and settings are
 * persisted server-side in a local SQLite file (`data/ollama-chat.db`) via the
 * Next.js route handlers under /api; the only outbound network calls are to the
 * local Ollama daemon (also proxied through /api to avoid CORS).
 *
 * Keep this file free of runtime imports so it can be used from both server
 * (DB repositories + proxy routes) and client (stores/components) code.
 */

// ---------------------------------------------------------------------------
// Core domain model
// ---------------------------------------------------------------------------

export type Role = "user" | "assistant" | "system";

// ---------------------------------------------------------------------------
// Attachments (uploaded documents + images)
// ---------------------------------------------------------------------------

export type AttachmentKind = "image" | "document";

/**
 * A file attached to a user message. Images are sent to a vision-capable model
 * as base64; documents are extracted to text and injected into the prompt.
 */
export interface Attachment {
  id: string;
  kind: AttachmentKind;
  /** Original filename, e.g. "report.pdf". */
  name: string;
  mime: string;
  /** Original size in bytes. */
  size: number;
  /** images only — a `data:<mime>;base64,...` URL (also used for the thumbnail). */
  dataUrl?: string;
  /** documents only — extracted (already length-capped) plain text. */
  text?: string;
}

/** Max chars of extracted document text kept per attachment (context budget). */
export const MAX_DOCUMENT_CHARS = 60_000;
/** Max upload size accepted by the extract endpoint (bytes). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Generation metadata derived from Ollama's final stream chunk. */
export interface GenerationStats {
  totalDurationMs?: number;
  loadDurationMs?: number;
  promptEvalCount?: number;
  evalCount?: number;
  /** Tokens per second, for display. */
  tokensPerSecond?: number;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  /** Model that produced an assistant message; undefined for user/system. */
  model?: string;
  /** Epoch milliseconds — stored as an INTEGER column; stable for sorting. */
  createdAt: number;
  stats?: GenerationStats;

  /** Files attached to this (user) message. */
  attachments?: Attachment[];

  // ---- Transient flags (set during a live turn) ----
  /** True while tokens are actively streaming into this message. */
  isStreaming?: boolean;
  /** Set when generation failed; enables the inline "Retry" affordance. */
  error?: string;
}

/** A conversation. The client carries its messages inlined; the DB stores them
 *  in a separate `messages` table (FK -> conversations, created_at ASC). */
export interface Chat {
  id: string;
  title: string;
  /** Model the chat was created with / last used. */
  model: string;
  /** Pinned chats sort above all others in the sidebar. */
  pinned: boolean;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export type ModelStatus = "available" | "loading" | "unavailable";

export interface ModelInfo {
  /** Full Ollama tag, e.g. "llama3:latest". */
  id: string;
  /** Base name, e.g. "llama3". */
  name: string;
  /** Pretty label for the selector, e.g. "Llama 3". */
  label: string;
  /** Max context window in tokens (best-effort). */
  contextLength?: number;
  family?: string;
  parameterSize?: string;
  sizeBytes?: number;
  /** True if the model can accept images (multimodal / vision capability). */
  vision?: boolean;
  status: ModelStatus;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ThemeMode = "light" | "dark" | "system";

export interface ChatParameters {
  temperature: number;
  topP: number;
  maxTokens: number;
}

/**
 * Persisted user settings. NOTE: theme is intentionally NOT here — it is owned
 * by next-themes (which persists it to localStorage itself). `selectedModel`
 * is the active model for new chats.
 */
export interface Settings extends ChatParameters {
  selectedModel: string;
  systemPrompt: string;
}

/** Nudges weaker local models to format code/commands like ChatGPT does. */
export const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful AI assistant. Respond in Markdown. Always put code and terminal/shell commands inside fenced code blocks (```) tagged with the correct language, e.g. ```python, ```bash, ```ts, ```json. Use inline `code` only for short identifiers. Keep prose outside code blocks.";

export const DEFAULT_SETTINGS: Settings = {
  temperature: 0.7,
  topP: 0.9,
  maxTokens: 2048,
  selectedModel: "",
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

// ---------------------------------------------------------------------------
// Chat request + streaming (client service <-> proxy)
// ---------------------------------------------------------------------------

/** A single turn in a ChatRequest. `images` are base64 strings (no data: prefix). */
export interface ChatRequestMessage {
  role: Role;
  content: string;
  images?: string[];
}

/** What the client ollama service / proxy expects for a generation. */
export interface ChatRequest {
  model: string;
  messages: ChatRequestMessage[];
  parameters: ChatParameters;
  systemPrompt?: string;
}

/** Callbacks the chat store passes into streamChat(). */
export interface StreamHandlers {
  onToken: (token: string) => void;
  onDone: (stats?: GenerationStats) => void;
  onError: (message: string) => void;
}

export interface ApiError {
  error: string;
}

// ---------------------------------------------------------------------------
// Raw Ollama wire types (what the daemon actually speaks)
// ---------------------------------------------------------------------------

export interface OllamaMessage {
  role: Role;
  content: string;
  /** Base64-encoded images (no data: prefix) for vision models. */
  images?: string[];
}

export interface OllamaChatOptions {
  temperature?: number;
  top_p?: number;
  num_predict?: number;
}

export interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  stream: boolean;
  options?: OllamaChatOptions;
}

export interface OllamaChatChunk {
  model: string;
  created_at: string;
  message?: OllamaMessage;
  done: boolean;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface OllamaModelDetails {
  family?: string;
  parameter_size?: string;
  quantization_level?: string;
}

export interface OllamaTag {
  name: string;
  model: string;
  size: number;
  digest: string;
  details?: OllamaModelDetails;
  /** Model capabilities, e.g. ["completion","tools","vision"]. */
  capabilities?: string[];
}

export interface OllamaTagsResponse {
  models: OllamaTag[];
}

export type HealthStatus = "online" | "offline" | "checking";
