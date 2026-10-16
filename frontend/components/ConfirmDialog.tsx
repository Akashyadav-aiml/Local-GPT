"use client";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";

export type ConfirmOptions = {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
};

/**
 * Re-confirm popup for actions that sign someone out or disconnect something.
 *
 *   const [confirm, confirmDialog] = useConfirm();
 *   ...
 *   if (!(await confirm({ title, body, confirmLabel }))) return;
 *   ...
 *   return <>{...}{confirmDialog}</>;
 *
 * Looks like the Topbar's "Disconnect 4XBO?" modal. Rendered into <body>
 * through a portal: the Topbar has `backdrop-blur`, which would otherwise
 * become the containing block of the fixed overlay and clip it to the header.
 * Cancel has focus first, so Enter or a stray tap never confirms by accident.
 * Escape and a click on the scrim cancel.
 */
export function useConfirm(): [(opts: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const [mounted, setMounted] = useState(false);
  const resolveRef = useRef<((ok: boolean) => void) | null>(null);
  const titleId = useId();

  useEffect(() => {
    setMounted(true);
    // An unmount while open answers "no", so an awaiting caller never hangs.
    return () => resolveRef.current?.(false);
  }, []);

  const confirm = useCallback((o: ConfirmOptions) => {
    // A second ask while one is open cancels the first.
    resolveRef.current?.(false);
    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve;
      setOpts(o);
    });
  }, []);

  const close = useCallback((ok: boolean) => {
    resolveRef.current?.(ok);
    resolveRef.current = null;
    setOpts(null);
  }, []);

  useEffect(() => {
    if (!opts) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [opts, close]);

  const dialog = mounted
    ? createPortal(
        <AnimatePresence>
          {opts && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.12 }}
              className="fixed inset-0 z-[60] bg-[var(--scrim)] flex items-center justify-center px-4"
              onClick={(e) => {
                if (e.target === e.currentTarget) close(false);
              }}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
            >
              <motion.div
                initial={{ opacity: 0, y: 8, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.98 }}
                transition={{ duration: 0.14 }}
                className="w-full max-w-sm bg-bg-surface border border-border-subtle rounded-lg shadow-xl p-5"
              >
                <h2 id={titleId} className="text-base font-semibold text-text-primary">
                  {opts.title}
                </h2>
                <p className="mt-2 text-sm text-text-secondary leading-relaxed">{opts.body}</p>
                <div className="mt-5 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => close(false)}
                    className="h-9 px-3 rounded-md text-sm font-medium text-text-secondary hover:bg-bg-elevated transition-colors"
                  >
                    {opts.cancelLabel || "Cancel"}
                  </button>
                  <button
                    type="button"
                    onClick={() => close(true)}
                    className="h-9 px-4 rounded-md text-sm font-semibold bg-status-offline text-white hover:opacity-90 transition-opacity"
                  >
                    {opts.confirmLabel}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )
    : null;

  return [confirm, dialog];
}
