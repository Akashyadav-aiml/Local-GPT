"use client";

/**
 * The one toast stack for the whole portal (every `notify.*` and `toast.*`
 * call lands here). Sonner keeps the behaviour (stacking, swipe, pause on
 * hover); the look is ours: a compact one-line pill-like card (icon tile +
 * short title; a description, when a call passes one, is clamped to two small
 * lines), close button on hover, in the portal's tokens so both themes
 * follow. It sits below the top bar. Keep messages short at the call site.
 */

import { CircleAlert, CircleCheck, Info, Loader2, TriangleAlert } from "lucide-react";
import { Toaster } from "sonner";

const chip = "inline-flex h-6 w-6 items-center justify-center rounded-md";

const ICONS = {
  success: (
    <span className={`${chip} text-status-online bg-[color-mix(in_srgb,var(--status-online)_14%,transparent)]`}>
      <CircleCheck size={14} strokeWidth={2.4} />
    </span>
  ),
  error: (
    <span className={`${chip} text-status-offline bg-[color-mix(in_srgb,var(--status-offline)_14%,transparent)]`}>
      <CircleAlert size={14} strokeWidth={2.4} />
    </span>
  ),
  warning: (
    <span className={`${chip} text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)]`}>
      <TriangleAlert size={14} strokeWidth={2.4} />
    </span>
  ),
  info: (
    <span className={`${chip} text-text-secondary bg-bg-elevated`}>
      <Info size={14} strokeWidth={2.4} />
    </span>
  ),
  loading: (
    <span className={`${chip} text-text-secondary bg-bg-elevated`}>
      <Loader2 size={14} strokeWidth={2.4} className="animate-spin" />
    </span>
  ),
};

export function AppToaster() {
  return (
    <Toaster
      position="top-right"
      closeButton
      duration={3000}
      visibleToasts={3}
      gap={8}
      // Clear of the 3.5rem top bar on every screen size.
      offset={{ top: 72, right: 16 }}
      mobileOffset={{ top: 68, left: 12, right: 12 }}
      icons={ICONS}
      toastOptions={{
        classNames: {
          toast:
            "group font-sans !w-[300px] max-w-[calc(100vw-24px)] !items-center !gap-2.5 !rounded-lg !border !border-border-subtle !bg-bg-surface !py-2 !pl-2.5 !pr-8 !shadow-lg",
          icon: "!m-0 !h-6 !w-6 shrink-0",
          content: "min-w-0 flex-1 !gap-0",
          title: "!text-[13px] !font-semibold !leading-5 !text-text-primary line-clamp-2 break-words",
          description: "!text-xs !leading-4 !text-text-tertiary line-clamp-2",
          closeButton:
            "!left-auto !right-1.5 !top-1/2 !h-5 !w-5 !-translate-y-1/2 !rounded-md !border-0 !bg-transparent !text-text-tertiary opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:!bg-bg-elevated hover:!text-text-primary",
          actionButton: "!rounded-md !bg-text-accent !text-bg-base !font-semibold",
          cancelButton: "!rounded-md !bg-bg-elevated !text-text-secondary",
        },
      }}
    />
  );
}
