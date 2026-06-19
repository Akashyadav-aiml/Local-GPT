"use client";

import { useCallback, useState } from "react";
import { nanoid } from "nanoid";
import { toast } from "sonner";

import { extractDocument } from "@/lib/api-client";
import { type Attachment, MAX_UPLOAD_BYTES } from "@/types";
import { formatBytes } from "@/utils";

/** Hard cap on how many attachments a single message may carry. */
export const MAX_ATTACHMENTS = 6;

/** Longest edge (px) an uploaded image is downscaled to before encoding. */
const MAX_IMAGE_DIMENSION = 1536;

/** JPEG quality used when re-encoding non-transparent images. */
const JPEG_QUALITY = 0.85;

export interface UseFileUpload {
  attachments: Attachment[];
  isProcessing: boolean;
  error: string | null;
  /** Process and add the given files (images encoded locally, docs extracted). */
  addFiles: (files: FileList | File[]) => Promise<void>;
  /** Remove a single pending attachment by id. */
  remove: (id: string) => void;
  /** Drop all pending attachments and clear any error. */
  clear: () => void;
}

export interface UseFileUploadOptions {
  /**
   * Whether image files may be attached. False for text-only models — image
   * files are then rejected up front with a friendly error (documents still
   * upload), so image data never reaches a model that can't see it.
   */
  allowImages?: boolean;
}

/** Friendly message shown when an image is attached to a text-only model. */
const IMAGE_BLOCKED_MESSAGE =
  "This model can't read images. Switch to a vision model (llava, gemma3, or qwen2.5vl) to attach images.";

/** True for the image MIME types we encode client-side. */
function isImage(file: File): boolean {
  return file.type.startsWith("image/");
}

/**
 * Load a File into an HTMLImageElement via an object URL (SSR-unsafe; only ever
 * called from the browser-only addFiles path). Revokes the URL on settle.
 */
function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read the image."));
    };
    img.src = url;
  });
}

/**
 * Downscale an image to fit within MAX_IMAGE_DIMENSION and re-encode it to a
 * `data:<mime>;base64,...` URL. PNGs (which may carry alpha) keep PNG; anything
 * else is re-encoded as JPEG to keep the base64 payload small. Returns the new
 * dataUrl plus the effective output MIME.
 */
async function encodeImage(
  file: File,
): Promise<{ dataUrl: string; mime: string }> {
  const img = await loadImage(file);
  const { naturalWidth: w, naturalHeight: h } = img;
  const longest = Math.max(w, h) || 1;
  const scale = longest > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / longest : 1;
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not supported in this browser.");
  ctx.drawImage(img, 0, 0, width, height);

  // Preserve transparency for alpha-capable formats (PNG/WebP/GIF); otherwise
  // prefer compact JPEG. (Canvas can't keep GIF animation, but it keeps the
  // first frame's alpha rather than flattening it onto black.)
  const keepLossless =
    file.type === "image/png" ||
    file.type === "image/webp" ||
    file.type === "image/gif";
  const outMime = keepLossless ? "image/png" : "image/jpeg";
  const dataUrl = keepLossless
    ? canvas.toDataURL("image/png")
    : canvas.toDataURL("image/jpeg", JPEG_QUALITY);

  return { dataUrl, mime: outMime };
}

/**
 * Composer upload state machine. Accepts images (downscaled + base64-encoded in
 * the browser) and documents (uploaded to /api/extract for text extraction),
 * enforcing the per-message size and count caps. SSR-safe: all browser APIs are
 * touched only inside the async addFiles handler.
 */
export function useFileUpload(
  options: UseFileUploadOptions = {},
): UseFileUpload {
  const { allowImages = true } = options;
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const incoming = Array.from(files);
      if (incoming.length === 0) return;

      setError(null);

      // Capacity is computed against the current count up front; the per-file
      // loop also guards so we never exceed MAX_ATTACHMENTS mid-batch.
      const startCount = attachments.length;
      if (startCount >= MAX_ATTACHMENTS) {
        const message = `You can attach up to ${MAX_ATTACHMENTS} files.`;
        setError(message);
        toast.error(message);
        return;
      }

      setIsProcessing(true);
      const added: Attachment[] = [];
      let lastError: string | null = null;

      try {
        for (const file of incoming) {
          if (startCount + added.length >= MAX_ATTACHMENTS) {
            lastError = `You can attach up to ${MAX_ATTACHMENTS} files.`;
            break;
          }

          // Never let image data through for a text-only model.
          if (isImage(file) && !allowImages) {
            lastError = IMAGE_BLOCKED_MESSAGE;
            toast.error(lastError);
            continue;
          }

          if (file.size > MAX_UPLOAD_BYTES) {
            lastError = `"${file.name}" is too large (max ${formatBytes(
              MAX_UPLOAD_BYTES,
            )}).`;
            toast.error(lastError);
            continue;
          }

          try {
            if (isImage(file)) {
              const { dataUrl, mime } = await encodeImage(file);
              added.push({
                id: nanoid(),
                kind: "image",
                name: file.name,
                mime,
                size: file.size,
                dataUrl,
              });
            } else {
              const attachment = await extractDocument(file);
              added.push(attachment);
            }
          } catch (err) {
            lastError =
              err instanceof Error
                ? err.message
                : `Failed to process "${file.name}".`;
            toast.error(lastError);
          }
        }

        if (added.length > 0) {
          setAttachments((prev) =>
            [...prev, ...added].slice(0, MAX_ATTACHMENTS),
          );
        }
        if (lastError) setError(lastError);
      } finally {
        setIsProcessing(false);
      }
    },
    [attachments.length, allowImages],
  );

  const remove = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    // Clear any stale upload error when the user removes an attachment.
    setError(null);
  }, []);

  const clear = useCallback(() => {
    setAttachments([]);
    setError(null);
  }, []);

  return { attachments, isProcessing, error, addFiles, remove, clear };
}
