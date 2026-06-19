"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface UseCopyToClipboardResult {
  /** True for `resetMs` after a successful copy, then auto-resets to false. */
  copied: boolean;
  /** Copies `text` to the clipboard; resolves once the attempt completes. */
  copy: (text: string) => Promise<void>;
}

/**
 * Copy-to-clipboard hook with a transient `copied` flag. Prefers the async
 * Clipboard API and falls back to a hidden `<textarea>` + `execCommand` for
 * insecure contexts or older browsers. The flag auto-resets after `resetMs`.
 */
export function useCopyToClipboard(resetMs = 2000): UseCopyToClipboardResult {
  const [copied, setCopied] = useState<boolean>(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Clean up any pending reset timer on unmount.
  useEffect(() => clearTimer, [clearTimer]);

  const copy = useCallback(
    async (text: string): Promise<void> => {
      let succeeded = false;

      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        try {
          await navigator.clipboard.writeText(text);
          succeeded = true;
        } catch {
          succeeded = false;
        }
      }

      if (!succeeded && typeof document !== "undefined") {
        succeeded = legacyCopy(text);
      }

      if (succeeded) {
        clearTimer();
        setCopied(true);
        timerRef.current = setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, resetMs);
      } else {
        setCopied(false);
      }
    },
    [clearTimer, resetMs],
  );

  return { copied, copy };
}

/** Fallback copy path using a temporary off-screen textarea. */
function legacyCopy(text: string): boolean {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  const selection = document.getSelection();
  const previousRange =
    selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let succeeded = false;
  try {
    succeeded = document.execCommand("copy");
  } catch {
    succeeded = false;
  }

  document.body.removeChild(textarea);

  // Restore any prior text selection we clobbered.
  if (previousRange && selection) {
    selection.removeAllRanges();
    selection.addRange(previousRange);
  }

  return succeeded;
}
