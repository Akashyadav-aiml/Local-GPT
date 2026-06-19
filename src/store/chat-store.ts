"use client";

import { create } from "zustand";
import { nanoid } from "nanoid";

import {
  appendMessages,
  createConversation,
  deleteConversation,
  deleteMessage,
  fetchConversations,
  patchMessage,
  renameConversation,
  setConversationPinned,
  type MessageInput,
} from "@/lib/api-client";
import {
  isVisionModelName,
  modelSupportsVision,
} from "@/lib/model-capabilities";
import { streamChat } from "@/services/ollama";
import type {
  Attachment,
  Chat,
  ChatRequest,
  ChatRequestMessage,
  GenerationStats,
  Message,
} from "@/types";
import { deriveTitle } from "@/utils";

import { useModelStore } from "./model-store";
import { useSettingsStore } from "./settings-store";

// ---------------------------------------------------------------------------
// Module-level transient refs (NOT part of reactive state)
// ---------------------------------------------------------------------------

/** The controller for the in-flight generation, if any. */
let activeController: AbortController | null = null;

/** The chat id the in-flight generation is writing into. */
let activeChatId: string | null = null;

// ---------------------------------------------------------------------------
// Store contract
// ---------------------------------------------------------------------------

export interface ChatStoreState {
  chats: Chat[];
  currentChatId: string | null;
  isStreaming: boolean;
  searchQuery: string;
  error: string | null;
  /** True once the conversation list has loaded from the server. */
  loaded: boolean;
}

export interface ChatStoreActions {
  /** Fetch the full conversation list from the server (sets `loaded`). */
  loadConversations: () => Promise<void>;
  /** Lazily start a new chat — only clears the current selection. */
  newChat: () => void;
  selectChat: (id: string) => void;
  deleteChat: (id: string) => Promise<void>;
  renameChat: (id: string, title: string) => Promise<void>;
  /** Pin or unpin a chat (toggles its current state). */
  togglePin: (id: string) => Promise<void>;
  pinConversation: (id: string) => Promise<void>;
  unpinConversation: (id: string) => Promise<void>;
  sendMessage: (content: string, attachments?: Attachment[]) => Promise<void>;
  stopGeneration: () => void;
  regenerate: () => Promise<void>;
  retryLast: () => Promise<void>;
  setSearchQuery: (q: string) => void;
  clearError: () => void;
}

export type ChatStore = ChatStoreState & ChatStoreActions;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Resolve the model to use for a turn: settings first, then first loaded model. */
function resolveActiveModel(): string {
  const fromSettings = useSettingsStore.getState().settings.selectedModel;
  if (fromSettings) return fromSettings;
  const first = useModelStore.getState().models[0];
  return first ? first.id : "";
}

/**
 * Return a new chats array with `chat.id === chatId` replaced by `updater(chat)`.
 * Non-matching chats are returned by reference. If no chat matches, the original
 * array is returned unchanged.
 */
function updateChatById(
  chats: Chat[],
  chatId: string,
  updater: (chat: Chat) => Chat,
): Chat[] {
  let changed = false;
  const next = chats.map((chat) => {
    if (chat.id !== chatId) return chat;
    changed = true;
    return updater(chat);
  });
  return changed ? next : chats;
}

/** Replace `message.id === messageId` inside a chat (immutably). */
function updateMessageInChat(
  chat: Chat,
  messageId: string,
  updater: (message: Message) => Message,
): Chat {
  let changed = false;
  const messages = chat.messages.map((message) => {
    if (message.id !== messageId) return message;
    changed = true;
    return updater(message);
  });
  if (!changed) return chat;
  return { ...chat, messages, updatedAt: Date.now() };
}

/** Strip a leading `data:<mime>;base64,` prefix, leaving the raw base64 payload. */
function stripDataUrlPrefix(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma === -1 ? dataUrl : dataUrl.slice(comma + 1);
}

/** Instruction synthesized (request-time only) for a file sent without text. */
const DEFAULT_ATTACHMENT_PROMPT =
  "Please read and analyze the attached file(s).";

interface ExpandOptions {
  allowImages: boolean;
  /**
   * True ONLY for the user turn currently being sent. Attachments (and the
   * synthesized analyze-prompt) are injected for that turn alone, so a file
   * uploaded in one message never bleeds into later messages' requests.
   */
  isCurrentTurn: boolean;
}

/**
 * Expand a stored {@link Message} into a wire {@link ChatRequestMessage}.
 *
 * Attachments only affect the message they belong to, and only on the turn
 * they were sent: when `isCurrentTurn` is true we fold the document text into
 * the content and collect image base64 into `images[]`; otherwise the message
 * contributes its plain stored text (no file data, no analyze instruction).
 */
function expandMessage(
  message: Message,
  options: ExpandOptions,
): ChatRequestMessage {
  let content = message.content;
  const images: string[] = [];

  const attachments = message.attachments ?? [];
  if (options.isCurrentTurn && attachments.length > 0) {
    const docs: string[] = [];
    for (const attachment of attachments) {
      if (
        attachment.kind === "document" &&
        typeof attachment.text === "string" &&
        attachment.text.length > 0
      ) {
        docs.push(`[Attached document: ${attachment.name}]\n${attachment.text}`);
      } else if (
        // Images are only ever forwarded to a vision-capable model.
        options.allowImages &&
        attachment.kind === "image" &&
        typeof attachment.dataUrl === "string" &&
        attachment.dataUrl.length > 0
      ) {
        images.push(stripDataUrlPrefix(attachment.dataUrl));
      }
    }
    // Synthesize an instruction for THIS request only when the user attached a
    // file but typed nothing. It is never stored, so it cannot persist.
    if (content.trim().length === 0) content = DEFAULT_ATTACHMENT_PROMPT;
    if (docs.length > 0) content += `\n\n${docs.join("\n\n")}`;
  }

  const result: ChatRequestMessage = { role: message.role, content };
  if (images.length > 0) result.images = images;
  return result;
}

/** Build the ChatRequest sent to the proxy from a chat's conversation history. */
function buildRequest(model: string, history: Message[]): ChatRequest {
  const { temperature, topP, maxTokens, systemPrompt } =
    useSettingsStore.getState().settings;
  // The hard guarantee: image data is only included when the target model can
  // actually see it. A text-only model never receives image bytes.
  const activeModel = useModelStore
    .getState()
    .models.find((m) => m.id === model);
  const allowImages =
    modelSupportsVision(activeModel) || isVisionModelName(model);

  // The current turn is the most recent user message — the ONLY message whose
  // attachments are sent. Every earlier turn is plain text in the transcript.
  let currentTurnId: string | null = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m && m.role === "user") {
      currentTurnId = m.id;
      break;
    }
  }

  const messages = history
    // Keep all user turns, but drop empty assistant turns (e.g. an interrupted
    // prior generation) so the outbound transcript stays well-formed.
    .filter(
      (m) =>
        m.role === "user" || (m.role === "assistant" && m.content.length > 0),
    )
    .map((m) =>
      expandMessage(m, { allowImages, isCurrentTurn: m.id === currentTurnId }),
    );

  return {
    model,
    messages,
    parameters: { temperature, topP, maxTokens },
    systemPrompt: systemPrompt.trim() ? systemPrompt : undefined,
  };
}

/** Serialize an in-memory Message into the API's MessageInput (drop transient flags). */
function toMessageInput(message: Message): MessageInput {
  const input: MessageInput = {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
  };
  if (message.model !== undefined) input.model = message.model;
  if (message.stats !== undefined) input.stats = message.stats;
  if (message.attachments !== undefined && message.attachments.length > 0) {
    input.attachments = message.attachments;
  }
  return input;
}

/** Read the current in-memory content of a message (for best-effort persistence). */
function readMessageContent(
  chats: Chat[],
  chatId: string,
  messageId: string,
): { content: string; stats?: GenerationStats; model?: string } | null {
  const chat = chats.find((c) => c.id === chatId);
  if (!chat) return null;
  const message = chat.messages.find((m) => m.id === messageId);
  if (!message) return null;
  const result: { content: string; stats?: GenerationStats; model?: string } = {
    content: message.content,
  };
  if (message.stats !== undefined) result.stats = message.stats;
  if (message.model !== undefined) result.model = message.model;
  return result;
}

// ---------------------------------------------------------------------------
// Best-effort one-time localStorage -> DB migration
// ---------------------------------------------------------------------------

const LEGACY_CHATS_KEY = "ollama-chat";
const LEGACY_SETTINGS_KEY = "ollama-chat-settings";

/** Shape of the old zustand-persisted chat blob (best-effort, defensive). */
interface LegacyPersist {
  state?: {
    chats?: Chat[];
  };
}

/**
 * If the server has no chats but the old localStorage blob holds some, import
 * them once (create each conversation + append its messages), then clear the
 * legacy keys. Returns the imported chats (newest-first) on success, or null.
 * Never throws.
 */
async function migrateLegacyChats(): Promise<Chat[] | null> {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LEGACY_CHATS_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as LegacyPersist;
    const legacyChats = parsed.state?.chats;
    if (!Array.isArray(legacyChats) || legacyChats.length === 0) {
      // Nothing to import, but still clear the stale keys.
      window.localStorage.removeItem(LEGACY_CHATS_KEY);
      window.localStorage.removeItem(LEGACY_SETTINGS_KEY);
      return null;
    }

    const imported: Chat[] = [];
    for (const legacy of legacyChats) {
      const model = legacy.model || resolveActiveModel();
      const created = await createConversation({
        id: legacy.id,
        model,
        title: legacy.title,
      });

      const cleanMessages = (legacy.messages ?? [])
        // Skip empty/interrupted assistant placeholders from the old build.
        .filter(
          (m) =>
            m.role === "user" ||
            m.role === "system" ||
            (m.role === "assistant" && m.content.length > 0),
        );

      let messages: Message[] = [];
      if (cleanMessages.length > 0) {
        const persisted = await appendMessages(
          legacy.id,
          cleanMessages.map(toMessageInput),
        );
        messages = persisted;
      }

      imported.push({ ...created, messages });
    }

    window.localStorage.removeItem(LEGACY_CHATS_KEY);
    window.localStorage.removeItem(LEGACY_SETTINGS_KEY);

    // Newest-first to match the server's updated_at DESC ordering.
    imported.sort((a, b) => b.updatedAt - a.updatedAt);
    return imported;
  } catch {
    // Never block the app on a failed migration.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useChatStore = create<ChatStore>()((set, get) => {
  /**
   * Drive a streaming generation for `assistantId` inside `chatId`, using
   * `history` (the messages preceding the assistant turn) as context. Always
   * updates the target chat BY ID so switching chats mid-stream is safe. On
   * completion, persists the final assistant content/stats to the DB (no
   * per-token writes). Toggles the global isStreaming flag + tracks the
   * controller.
   */
  const runStream = async (
    chatId: string,
    assistantId: string,
    model: string,
    history: Message[],
  ): Promise<void> => {
    // Enforce a single live stream: abort any prior generation so its controller
    // is never orphaned (it would keep writing tokens upstream).
    if (activeController) {
      activeController.abort();
      activeController = null;
      activeChatId = null;
    }

    const controller = new AbortController();
    activeController = controller;
    activeChatId = chatId;

    set({ isStreaming: true, error: null });

    let finalStats: GenerationStats | undefined;
    let streamError: string | null = null;

    const finishStreaming = () => {
      if (activeController === controller) {
        activeController = null;
        activeChatId = null;
      }
      // Only clear the global flag if no newer stream has started.
      if (!activeController) set({ isStreaming: false });
    };

    try {
      await streamChat(
        buildRequest(model, history),
        {
          onToken: (token) => {
            // In-memory ONLY — never persist per token.
            set((state) => ({
              chats: updateChatById(state.chats, chatId, (chat) =>
                updateMessageInChat(chat, assistantId, (message) => ({
                  ...message,
                  content: message.content + token,
                })),
              ),
            }));
          },
          onDone: (stats?: GenerationStats) => {
            finalStats = stats;
            set((state) => ({
              chats: updateChatById(state.chats, chatId, (chat) =>
                updateMessageInChat(chat, assistantId, (message) => ({
                  ...message,
                  isStreaming: false,
                  stats,
                  error: undefined,
                })),
              ),
            }));
          },
          onError: (message: string) => {
            streamError = message;
            set((state) => ({
              error: message,
              chats: updateChatById(state.chats, chatId, (chat) =>
                updateMessageInChat(chat, assistantId, (msg) => ({
                  ...msg,
                  isStreaming: false,
                  error: message,
                })),
              ),
            }));
          },
        },
        controller.signal,
      );
    } catch {
      streamError = streamError ?? "Generation failed.";
      set((state) => ({
        chats: updateChatById(state.chats, chatId, (chat) =>
          updateMessageInChat(chat, assistantId, (message) =>
            message.isStreaming
              ? {
                  ...message,
                  isStreaming: false,
                  error: message.error ?? "Generation failed.",
                }
              : message,
          ),
        ),
      }));
    } finally {
      finishStreaming();
    }

    // Persist the result. If the caller aborted, stopGeneration handles the
    // best-effort save, so skip here to avoid a duplicate write race.
    if (!controller.signal.aborted) {
      const snapshot = readMessageContent(get().chats, chatId, assistantId);
      if (snapshot) {
        try {
          await patchMessage(chatId, assistantId, {
            content: snapshot.content,
            stats: streamError ? undefined : finalStats,
            model,
          });
        } catch {
          // Best-effort — the in-memory state already reflects the result.
        }
      }
    }
  };

  /** Optimistically set a chat's pinned state, persisting it (revert on error). */
  const applyPin = async (id: string, pinned: boolean): Promise<void> => {
    const chat = get().chats.find((c) => c.id === id);
    if (!chat || chat.pinned === pinned) return;

    // Optimistic — does NOT bump updatedAt, so recency order is preserved.
    set((state) => ({
      chats: updateChatById(state.chats, id, (c) => ({ ...c, pinned })),
    }));

    try {
      await setConversationPinned(id, pinned);
    } catch (err) {
      // Revert on failure.
      set((state) => ({
        chats: updateChatById(state.chats, id, (c) => ({
          ...c,
          pinned: !pinned,
        })),
        error:
          err instanceof Error ? err.message : "Failed to update the pin.",
      }));
    }
  };

  return {
    chats: [],
    currentChatId: null,
    isStreaming: false,
    searchQuery: "",
    error: null,
    loaded: false,

    loadConversations: async () => {
      try {
        let chats = await fetchConversations();

        // One-time best-effort migration from the old localStorage build.
        if (chats.length === 0) {
          const migrated = await migrateLegacyChats();
          if (migrated && migrated.length > 0) chats = migrated;
        }

        set({ chats, loaded: true });
      } catch (err) {
        set({
          loaded: true,
          error:
            err instanceof Error ? err.message : "Failed to load conversations.",
        });
      }
    },

    newChat: () => {
      set({ currentChatId: null, error: null });
    },

    selectChat: (id) => {
      // Chats already carry their messages, so just switch the selection.
      set({ currentChatId: id, error: null });
    },

    deleteChat: async (id) => {
      // If we're deleting the chat currently being streamed, abort it.
      if (activeChatId === id && activeController) {
        activeController.abort();
        activeController = null;
        activeChatId = null;
      }
      // Optimistic local removal.
      set((state) => {
        const chats = state.chats.filter((chat) => chat.id !== id);
        const currentChatId =
          state.currentChatId === id ? null : state.currentChatId;
        return {
          chats,
          currentChatId,
          isStreaming: activeController ? state.isStreaming : false,
        };
      });
      try {
        await deleteConversation(id);
      } catch (err) {
        set({
          error:
            err instanceof Error ? err.message : "Failed to delete the chat.",
        });
      }
    },

    renameChat: async (id, title) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      // Optimistic local update.
      set((state) => ({
        chats: updateChatById(state.chats, id, (chat) => ({
          ...chat,
          title: trimmed,
          updatedAt: Date.now(),
        })),
      }));
      try {
        await renameConversation(id, trimmed);
      } catch (err) {
        set({
          error:
            err instanceof Error ? err.message : "Failed to rename the chat.",
        });
      }
    },

    togglePin: async (id) => {
      const chat = get().chats.find((c) => c.id === id);
      if (!chat) return;
      await applyPin(id, !chat.pinned);
    },

    pinConversation: async (id) => {
      await applyPin(id, true);
    },

    unpinConversation: async (id) => {
      await applyPin(id, false);
    },

    setSearchQuery: (q) => {
      set({ searchQuery: q });
    },

    clearError: () => {
      set({ error: null });
    },

    stopGeneration: () => {
      if (activeController) activeController.abort();
      const chatId = activeChatId;
      activeController = null;
      activeChatId = null;

      let assistantId: string | null = null;
      set((state) => {
        if (!chatId) return { isStreaming: false };
        const chats = state.chats.map((chat) => {
          if (chat.id !== chatId) return chat;
          return {
            ...chat,
            messages: chat.messages.map((message) => {
              if (!message.isStreaming) return message;
              assistantId = message.id;
              return { ...message, isStreaming: false };
            }),
          };
        });
        return { chats, isStreaming: false };
      });

      // Best-effort: persist the partial content so the interrupted turn sticks.
      if (chatId && assistantId) {
        const snapshot = readMessageContent(get().chats, chatId, assistantId);
        if (snapshot) {
          void patchMessage(chatId, assistantId, {
            content: snapshot.content,
            model: snapshot.model,
          }).catch(() => {});
        }
      }
    },

    sendMessage: async (content, attachments) => {
      const text = content.trim();
      const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
      // Allow a turn with no text as long as it carries at least one attachment.
      if (!text && !hasAttachments) return;

      const model = resolveActiveModel();
      if (!model) {
        set({ error: "No model is available. Is Ollama running?" });
        return;
      }

      const now = Date.now();
      let chatId = get().currentChatId;

      // Lazily create a conversation on first send.
      if (!chatId || !get().chats.some((c) => c.id === chatId)) {
        try {
          // Title from the typed text, or the first file's name for a
          // file-only first message.
          const firstAttachmentName =
            attachments && attachments.length > 0
              ? attachments[0]?.name ?? ""
              : "";
          const created = await createConversation({
            model,
            title: deriveTitle(text || firstAttachmentName),
          });
          chatId = created.id;
          set((state) => ({
            chats: [created, ...state.chats],
            currentChatId: created.id,
            error: null,
          }));
        } catch (err) {
          set({
            error:
              err instanceof Error
                ? err.message
                : "Failed to create the conversation.",
          });
          return;
        }
      }

      // Capture the target id up front — never assume currentChatId is unchanged.
      const targetChatId = chatId;

      const userMessage: Message = {
        id: nanoid(),
        role: "user",
        content: text,
        createdAt: now,
      };
      if (hasAttachments) userMessage.attachments = attachments;
      const assistantMessage: Message = {
        id: nanoid(),
        role: "assistant",
        content: "",
        model,
        createdAt: now + 1,
        isStreaming: true,
      };

      // Optimistically append both messages (and set model) on the target chat.
      set((state) => ({
        error: null,
        chats: updateChatById(state.chats, targetChatId, (chat) => ({
          ...chat,
          model,
          messages: [...chat.messages, userMessage, assistantMessage],
          updatedAt: now,
        })),
      }));

      // Persist both rows (empty placeholder content for the assistant).
      try {
        await appendMessages(targetChatId, [
          toMessageInput(userMessage),
          toMessageInput({ ...assistantMessage, content: "" }),
        ]);
      } catch (err) {
        set((state) => ({
          error:
            err instanceof Error
              ? err.message
              : "Failed to save the message.",
          chats: updateChatById(state.chats, targetChatId, (chat) =>
            updateMessageInChat(chat, assistantMessage.id, (message) => ({
              ...message,
              isStreaming: false,
              error: "Failed to save the message.",
            })),
          ),
        }));
        return;
      }

      // Context = everything up to and including the new user message.
      const targetChat = get().chats.find((c) => c.id === targetChatId);
      if (!targetChat) return;
      const history = targetChat.messages.filter(
        (m) => m.id !== assistantMessage.id,
      );

      await runStream(targetChatId, assistantMessage.id, model, history);
    },

    regenerate: async () => {
      const chatId = get().currentChatId;
      if (!chatId) return;
      const chat = get().chats.find((c) => c.id === chatId);
      if (!chat) return;

      // Find the last assistant message and the preceding history.
      let lastAssistantIndex = -1;
      for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
        const message = chat.messages[i];
        if (message && message.role === "assistant") {
          lastAssistantIndex = i;
          break;
        }
      }
      if (lastAssistantIndex === -1) return;

      const lastAssistant = chat.messages[lastAssistantIndex];
      if (!lastAssistant) return;

      const model = resolveActiveModel() || chat.model;
      const history = chat.messages.slice(0, lastAssistantIndex);
      // Need at least one user message to regenerate from.
      if (!history.some((m) => m.role === "user")) return;

      const lastAssistantId = lastAssistant.id;
      const assistantId = nanoid();
      const fresh: Message = {
        id: assistantId,
        role: "assistant",
        content: "",
        model,
        createdAt: Date.now(),
        isStreaming: true,
      };

      // Optimistically drop the old assistant and append a fresh placeholder.
      set((state) => ({
        error: null,
        chats: updateChatById(state.chats, chatId, (c) => ({
          ...c,
          messages: [...history, fresh],
          updatedAt: Date.now(),
        })),
      }));

      // Delete the stale assistant row, then persist the fresh placeholder.
      try {
        await deleteMessage(chatId, lastAssistantId);
        await appendMessages(chatId, [
          toMessageInput({ ...fresh, content: "" }),
        ]);
      } catch (err) {
        set({
          error:
            err instanceof Error
              ? err.message
              : "Failed to regenerate the response.",
        });
        return;
      }

      await runStream(chatId, assistantId, model, history);
    },

    retryLast: async () => {
      const chatId = get().currentChatId;
      if (!chatId) return;
      const chat = get().chats.find((c) => c.id === chatId);
      if (!chat) return;

      let lastAssistantIndex = -1;
      for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
        const message = chat.messages[i];
        if (message && message.role === "assistant") {
          lastAssistantIndex = i;
          break;
        }
      }
      if (lastAssistantIndex === -1) return;

      const assistant = chat.messages[lastAssistantIndex];
      if (!assistant) return;

      const model = resolveActiveModel() || chat.model;
      const history = chat.messages.slice(0, lastAssistantIndex);
      if (!history.some((m) => m.role === "user")) return;

      const assistantId = assistant.id;

      // Reset the existing assistant message in place for a fresh stream.
      set((state) => ({
        error: null,
        chats: updateChatById(state.chats, chatId, (c) => ({
          ...c,
          messages: [
            ...history,
            {
              ...assistant,
              content: "",
              model,
              error: undefined,
              stats: undefined,
              isStreaming: true,
            },
          ],
          updatedAt: Date.now(),
        })),
      }));

      // Persist the reset (empty content) before streaming.
      try {
        await patchMessage(chatId, assistantId, { content: "", model });
      } catch (err) {
        set({
          error:
            err instanceof Error ? err.message : "Failed to retry.",
        });
        return;
      }

      await runStream(chatId, assistantId, model, history);
    },
  };
});

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

/** Return the currently selected chat, or null. Stable for non-reactive reads. */
export function getCurrentChat(state: ChatStore): Chat | null {
  if (!state.currentChatId) return null;
  return state.chats.find((chat) => chat.id === state.currentChatId) ?? null;
}
