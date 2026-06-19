"use client";

import { memo, useState } from "react";
import { FileText } from "lucide-react";

import { Dialog, DialogContent } from "@/components/ui/dialog";
import type { Attachment } from "@/types";
import { cn, formatBytes } from "@/utils";

export interface MessageAttachmentsProps {
  attachments: Attachment[];
  className?: string;
}

/** A single document chip: file icon + name + size. */
function DocumentChip({ attachment }: { attachment: Attachment }) {
  return (
    <div
      className="flex max-w-[16rem] items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-left"
      title={attachment.name}
    >
      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0">
        <div className="truncate text-xs font-medium text-foreground">
          {attachment.name}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {formatBytes(attachment.size)}
        </div>
      </div>
    </div>
  );
}

/**
 * Render a user message's attachments above its text: images as rounded
 * thumbnails (click to open a lightbox dialog) and documents as compact chips.
 * Memoized — attachments never change once a message is persisted.
 */
function MessageAttachmentsBase({
  attachments,
  className,
}: MessageAttachmentsProps) {
  const [preview, setPreview] = useState<Attachment | null>(null);

  if (attachments.length === 0) return null;

  const images = attachments.filter(
    (a): a is Attachment & { dataUrl: string } =>
      a.kind === "image" && typeof a.dataUrl === "string",
  );
  const documents = attachments.filter((a) => a.kind === "document");

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((image) => (
            <button
              key={image.id}
              type="button"
              onClick={() => setPreview(image)}
              className="group/thumb relative overflow-hidden rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Open ${image.name}`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={image.dataUrl}
                alt={image.name}
                className="h-28 w-28 object-cover transition-transform group-hover/thumb:scale-105"
              />
            </button>
          ))}
        </div>
      ) : null}

      {documents.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {documents.map((doc) => (
            <DocumentChip key={doc.id} attachment={doc} />
          ))}
        </div>
      ) : null}

      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        <DialogContent className="max-w-3xl border-none bg-transparent p-0 shadow-none">
          {preview?.dataUrl ? (
            <a
              href={preview.dataUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={preview.dataUrl}
                alt={preview.name}
                className="mx-auto max-h-[80vh] w-auto rounded-lg object-contain"
              />
            </a>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export const MessageAttachments = memo(MessageAttachmentsBase);
MessageAttachments.displayName = "MessageAttachments";
