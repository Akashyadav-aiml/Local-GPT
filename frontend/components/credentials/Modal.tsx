"use client";
import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";

/**
 * Dialog shell for the Credentials forms. Portals to <body> for the same
 * reason as ConfirmDialog (the Topbar's backdrop-blur would clip a fixed
 * overlay). Escape, the X and a click on the scrim all call `onClose`; the
 * caller decides whether that needs a "discard changes?" check.
 */
export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  wide = false,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Omit for a dialog whose actions live in its body. */
  footer?: ReactNode;
  wide?: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  const titleId = useId();

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!mounted) return null;
  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.12 }}
          className="fixed inset-0 z-50 bg-[var(--scrim)] flex items-end sm:items-center justify-center sm:px-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.14 }}
            className={`w-full ${wide ? "sm:max-w-2xl" : "sm:max-w-md"} max-h-[92dvh] flex flex-col bg-bg-surface border border-border-subtle rounded-t-xl sm:rounded-xl shadow-xl`}
          >
            <div className="flex items-center justify-between gap-3 px-5 pt-5 pb-3">
              <h2 id={titleId} className="text-lg font-semibold text-text-primary tracking-tight">
                {title}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
              >
                <X size={18} />
              </button>
            </div>
            <div className={`px-5 ${footer ? "pb-4" : "pb-5"} overflow-y-auto min-h-0`}>{children}</div>
            {footer && (
              <div className="px-5 py-4 border-t border-border-subtle flex items-center justify-end gap-2">
                {footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export const primaryButton =
  "inline-flex items-center justify-center gap-2 h-10 px-4 rounded-lg text-sm font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity duration-200 disabled:opacity-50 disabled:cursor-not-allowed";
export const secondaryButton =
  "inline-flex items-center justify-center gap-2 h-10 px-3.5 rounded-lg text-sm font-semibold border border-border-subtle bg-bg-surface text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors duration-200 disabled:opacity-50";
export const ghostButton =
  "inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg text-sm font-medium text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-50";
export const textInput =
  "w-full bg-bg-base border border-border-subtle rounded-lg px-3 py-[7px] leading-6 text-[15px] text-text-primary placeholder:text-text-disabled outline-none focus-visible:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]";
