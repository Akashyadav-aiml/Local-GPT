"use client";

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import TextareaAutosize from "react-textarea-autosize";
import { motion } from "framer-motion";
import {
  ArrowUp,
  FileText,
  Loader2,
  Paperclip,
  Square,
  X,
} from "lucide-react";

import { ModelSelector } from "@/components/models/model-selector";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useFileUpload } from "@/hooks/use-file-upload";
import { modelSupportsVision } from "@/lib/model-capabilities";
import { useChatStore, useModelStore, useSettingsStore } from "@/store";
import { cn, formatBytes } from "@/utils";

/** Document file types the composer always accepts. */
const ACCEPT_DOCS =
  ".pdf,.docx,.doc,.txt,.md,.markdown,.csv,.tsv,.json,.log,.xml,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.cs,.rb,.php,.sh,.sql,.html,.css";

/** Documents + images — only offered when the active model has vision. */
const ACCEPT_WITH_IMAGES = `image/*,${ACCEPT_DOCS}`;

export function ChatInput() {
  const [value, setValue] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const sendMessage = useChatStore((s) => s.sendMessage);
  const stopGeneration = useChatStore((s) => s.stopGeneration);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const health = useModelStore((s) => s.health);
  const models = useModelStore((s) => s.models);
  const selectedModel = useSettingsStore((s) => s.settings.selectedModel);

  // Resolve the model that will actually run (mirror the store's fallback to
  // the first model) and whether it can accept images. Image uploads are gated
  // on this so image data never reaches a text-only model.
  const isVisionModel = useMemo(() => {
    const active = models.find((m) => m.id === selectedModel) ?? models[0];
    return modelSupportsVision(active);
  }, [models, selectedModel]);

  const { attachments, isProcessing, error, addFiles, remove, clear } =
    useFileUpload({ allowImages: isVisionModel });

  const isOffline = health === "offline";
  const trimmed = value.trim();
  const hasAttachments = attachments.length > 0;
  const canSend =
    (trimmed.length > 0 || hasAttachments) &&
    !isStreaming &&
    !isOffline &&
    !isProcessing;

  const submit = useCallback(() => {
    if (isStreaming || isOffline || isProcessing) return;
    const text = value.trim();
    // Final guard: never send image attachments to a text-only model.
    const current = isVisionModel
      ? attachments
      : attachments.filter((a) => a.kind !== "image");
    if (!text && current.length === 0) return;

    // Clear the composer's attachments BEFORE sending so they can never be
    // reused by the next message.
    setValue("");
    clear();
    // Pass the user's actual text (may be empty). The "analyze the file"
    // instruction is synthesized at request time for THIS turn only — it is
    // never stored, so it cannot persist into later messages.
    void sendMessage(text, current.length > 0 ? current : undefined);
    // Restore focus for rapid follow-ups.
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [
    value,
    attachments,
    isVisionModel,
    isStreaming,
    isOffline,
    isProcessing,
    sendMessage,
    clear,
  ]);

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      submit();
    },
    [submit],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing
      ) {
        event.preventDefault();
        submit();
      }
    },
    [submit],
  );

  const handleStop = useCallback(() => {
    stopGeneration();
  }, [stopGeneration]);

  const handlePickFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files;
      if (files && files.length > 0) void addFiles(files);
      // Reset so re-selecting the same file fires onChange again.
      event.target.value = "";
    },
    [addFiles],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (isOffline) return;
      if (Array.from(event.dataTransfer.types).includes("Files")) {
        event.preventDefault();
        setIsDragging(true);
      }
    },
    [isOffline],
  );

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    // Only clear when the cursor actually leaves the composer (not a child).
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setIsDragging(false);
      if (isOffline) return;
      const files = event.dataTransfer.files;
      if (files && files.length > 0) void addFiles(files);
    },
    [isOffline, addFiles],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.files;
      if (items && items.length > 0) {
        const imageFiles = Array.from(items).filter((f) =>
          f.type.startsWith("image/"),
        );
        if (imageFiles.length > 0) {
          event.preventDefault();
          void addFiles(imageFiles);
        }
      }
    },
    [addFiles],
  );

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className="w-full px-4 pb-4 md:px-6"
    >
      <form
        onSubmit={handleSubmit}
        className="mx-auto w-full max-w-3xl"
        aria-label="Send a message"
      >
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            "flex flex-col gap-2 rounded-2xl border border-input bg-background p-2 shadow-sm transition-colors",
            "focus-within:border-foreground/30 focus-within:ring-1 focus-within:ring-ring",
            isDragging && "border-foreground/40 ring-1 ring-ring",
          )}
        >
          {/* Hidden native file input, triggered by the paperclip button. */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={isVisionModel ? ACCEPT_WITH_IMAGES : ACCEPT_DOCS}
            onChange={handleFileChange}
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
          />

          {/* Pending attachments + processing spinner */}
          {hasAttachments || isProcessing ? (
            <div className="flex flex-wrap items-center gap-2 px-1 pt-1">
              {attachments.map((attachment) => (
                <div
                  key={attachment.id}
                  className="group/att relative flex items-center"
                >
                  {attachment.kind === "image" && attachment.dataUrl ? (
                    <div className="relative h-16 w-16 overflow-hidden rounded-lg border border-border">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={attachment.dataUrl}
                        alt={attachment.name}
                        className="h-full w-full object-cover"
                      />
                    </div>
                  ) : (
                    <div
                      className="flex max-w-[14rem] items-center gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5"
                      title={attachment.name}
                    >
                      <FileText
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-foreground">
                          {attachment.name}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {formatBytes(attachment.size)}
                        </div>
                      </div>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => remove(attachment.id)}
                    aria-label={`Remove ${attachment.name}`}
                    className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {isProcessing ? (
                <div className="flex h-16 w-16 items-center justify-center rounded-lg border border-dashed border-border text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Upload error (incl. the friendly image-not-supported message) */}
          {error ? (
            <div className="mx-1 text-[11px] text-destructive" role="alert">
              {error}
            </div>
          ) : null}

          <TextareaAutosize
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            minRows={1}
            maxRows={8}
            placeholder={
              isOffline
                ? "Ollama is offline — start the daemon to chat…"
                : "Message Ollama…"
            }
            disabled={isOffline}
            aria-label="Message"
            className={cn(
              "scrollbar-thin w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-6",
              "placeholder:text-muted-foreground focus-visible:outline-none",
              "disabled:cursor-not-allowed disabled:opacity-60",
            )}
          />

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <ModelSelector />

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-muted-foreground"
                    onClick={handlePickFiles}
                    disabled={isOffline || isProcessing}
                    aria-label={
                      isVisionModel
                        ? "Attach images or documents"
                        : "Attach documents"
                    }
                  >
                    <Paperclip className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {isVisionModel
                    ? "Attach images or documents"
                    : "Attach documents · images need a vision model"}
                </TooltipContent>
              </Tooltip>
            </div>

            {isStreaming ? (
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className="h-8 w-8 rounded-full"
                onClick={handleStop}
                aria-label="Stop generating"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                className="h-8 w-8 rounded-full"
                disabled={!canSend}
                aria-label="Send message"
              >
                <ArrowUp className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        <p className="mt-2 text-center text-[11px] text-muted-foreground/70">
          Press Enter to send · Shift + Enter for a new line
        </p>
      </form>
    </motion.div>
  );
}
