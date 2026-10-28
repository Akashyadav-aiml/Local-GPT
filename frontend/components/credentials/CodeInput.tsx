"use client";
import { forwardRef, useState } from "react";
import clsx from "clsx";

/**
 * Six-box authenticator code field. One real (transparent) input sits on top
 * of the boxes, so paste, SMS/one-time-code autofill, the numeric keypad and
 * screen readers all see an ordinary text field. No blinking caret: the
 * active box is marked with a steady accent border.
 */
export const CodeInput = forwardRef<
  HTMLInputElement,
  {
    id?: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    // Fires once the sixth digit is in.
    onComplete?: (value: string) => void;
    invalid?: boolean;
    disabled?: boolean;
    describedBy?: string;
    size?: "md" | "lg";
  }
>(function CodeInput({ id, label, value, onChange, onComplete, invalid, disabled, describedBy, size = "lg" }, ref) {
  const [focused, setFocused] = useState(false);
  const active = Math.min(value.length, 5);

  return (
    <div className={clsx("relative", disabled && "opacity-60")}>
      <div aria-hidden className="grid grid-cols-6 gap-2">
        {Array.from({ length: 6 }, (_, i) => {
          const digit = value[i];
          const current = focused && !disabled && i === active;
          return (
            <div
              key={i}
              className={clsx(
                "flex items-center justify-center rounded-xl border bg-bg-elevated font-mono font-semibold text-text-primary transition-colors",
                size === "lg" ? "h-14 text-2xl" : "h-11 text-lg",
                invalid
                  ? "border-status-offline"
                  : current
                    ? "border-text-accent ring-2 ring-[color-mix(in_srgb,var(--text-accent)_25%,transparent)]"
                    : digit
                      ? "border-[color-mix(in_srgb,var(--text-primary)_28%,transparent)]"
                      : "border-[color-mix(in_srgb,var(--text-primary)_14%,transparent)]",
              )}
            >
              {digit ?? ""}
            </div>
          );
        })}
      </div>
      <input
        ref={ref}
        id={id}
        value={value}
        disabled={disabled}
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="one-time-code"
        maxLength={6}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => {
          const next = e.target.value.replace(/\D/g, "").slice(0, 6);
          onChange(next);
          if (next.length === 6) onComplete?.(next);
        }}
        // text-base keeps iOS from zooming in on focus.
        className="absolute inset-0 h-full w-full cursor-text bg-transparent text-base text-transparent caret-transparent opacity-0 outline-none"
      />
    </div>
  );
});
