"use client";
import { forwardRef, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Check } from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";

export type CodePhase = "idle" | "verifying" | "success" | "error";

const RING_RADIUS = 58;
const RING_HEIGHT = 184;
const GAP_PX = 8;

/**
 * Six-box authenticator code field. One real (transparent) input sits on top
 * of the boxes, so paste, SMS/one-time-code autofill, the numeric keypad and
 * screen readers all see an ordinary text field. No blinking caret: the
 * active box is marked with a steady accent border.
 *
 * `phase` (optional) animates a check: "verifying" lifts the boxes into a
 * spinning ring, "success" folds them into a green check, "error" drops them
 * back into the row with a shake. Callers that omit it get the plain field.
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
    phase?: CodePhase;
  }
>(function CodeInput(
  { id, label, value, onChange, onComplete, invalid, disabled, describedBy, size = "lg", phase = "idle" },
  ref,
) {
  const [focused, setFocused] = useState(false);
  const [width, setWidth] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const active = Math.min(value.length, 5);
  const rowHeight = size === "lg" ? 56 : 44;
  const lifted = phase === "verifying" || phase === "success";

  // The ring is laid out from the row's real width, read when the check starts.
  useLayoutEffect(() => {
    if (lifted && gridRef.current) setWidth(gridRef.current.offsetWidth);
  }, [lifted]);

  const cell = (width - GAP_PX * 5) / 6;
  const offsetToCenter = (i: number) => width / 2 - (i * (cell + GAP_PX) + cell / 2);

  function boxTarget(i: number) {
    if (phase === "verifying" && width) {
      const angle = (i / 6) * Math.PI * 2 - Math.PI / 2;
      return {
        x: offsetToCenter(i) + RING_RADIUS * Math.cos(angle),
        y: RING_RADIUS * Math.sin(angle),
        scale: 0.78,
        opacity: 1,
      };
    }
    if (phase === "success" && width) return { x: offsetToCenter(i), y: 0, scale: 0.3, opacity: 0 };
    return { x: 0, y: 0, scale: 1, opacity: 1 };
  }

  return (
    <MotionConfig reducedMotion="user">
      <motion.div
        className={clsx("relative flex items-center", disabled && "opacity-60")}
        initial={false}
        animate={{ height: lifted ? RING_HEIGHT : rowHeight }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
      >
        <motion.div
          ref={gridRef}
          aria-hidden
          className="grid w-full grid-cols-6 gap-2"
          initial={false}
          animate={
            phase === "verifying"
              ? { rotate: 360, x: 0 }
              : phase === "error"
                ? { rotate: 0, x: [0, -10, 10, -7, 7, -3, 0] }
                : { rotate: 0, x: 0 }
          }
          transition={
            phase === "verifying"
              ? { rotate: { duration: 2.4, ease: "linear", repeat: Infinity, delay: 0.35 } }
              : { duration: 0.45 }
          }
        >
          {Array.from({ length: 6 }, (_, i) => {
            const digit = value[i];
            const current = phase === "idle" && focused && !disabled && i === active;
            return (
              <motion.div
                key={i}
                initial={false}
                animate={boxTarget(i)}
                transition={{ type: "spring", stiffness: 260, damping: 24, delay: lifted ? i * 0.03 : 0 }}
                className={clsx(
                  "flex items-center justify-center rounded-lg border bg-bg-base font-mono font-semibold text-text-primary transition-[border-color,box-shadow] duration-200",
                  size === "lg" ? "h-14 text-2xl" : "h-11 text-lg",
                  invalid || phase === "error"
                    ? "border-status-offline"
                    : lifted
                      ? "border-[color-mix(in_srgb,var(--text-accent)_80%,transparent)] shadow-[0_0_14px_color-mix(in_srgb,var(--text-accent)_35%,transparent)]"
                      : current
                        ? "border-[color-mix(in_srgb,var(--text-accent)_70%,transparent)] shadow-[var(--focus-ring)]"
                        : "border-border-subtle",
                )}
              >
                {digit ?? ""}
              </motion.div>
            );
          })}
        </motion.div>

        <AnimatePresence>
          {phase === "success" && (
            <motion.div
              key="ok"
              aria-hidden
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.3, delay: 0.15 }}
            >
              <div className="absolute h-44 w-44 rounded-full bg-[radial-gradient(circle,color-mix(in_srgb,var(--status-online)_28%,transparent),transparent_70%)]" />
              <motion.div
                className="absolute h-36 w-36 rounded-full border border-status-online/40"
                initial={{ scale: 0.4, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ duration: 0.6, delay: 0.2, ease: [0.22, 1, 0.36, 1] }}
              />
              <motion.div
                className="relative flex h-14 w-14 items-center justify-center rounded-xl border-2 border-status-online bg-bg-base text-status-online shadow-[0_0_24px_color-mix(in_srgb,var(--status-online)_45%,transparent)]"
                initial={{ scale: 0.3, rotate: -45 }}
                animate={{ scale: 1, rotate: 0 }}
                transition={{ type: "spring", stiffness: 320, damping: 18, delay: 0.25 }}
              >
                <motion.span
                  initial={{ scale: 0, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: "spring", stiffness: 400, damping: 16, delay: 0.45 }}
                >
                  <Check size={28} strokeWidth={3} />
                </motion.span>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <input
          ref={ref}
          id={id}
          value={value}
          disabled={disabled}
          readOnly={lifted}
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
      </motion.div>
    </MotionConfig>
  );
});
