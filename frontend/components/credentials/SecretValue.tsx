"use client";
import { useState } from "react";
import { Copy, Eye, EyeOff } from "lucide-react";

const MASK = "••••••••";

const iconButton =
  "inline-flex h-9 w-9 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-bg-surface hover:text-text-primary";

/**
 * One field as its own card inside a credential's <dl>: the name above the
 * value, copy (and show/hide for secrets) on the right. Secret values start
 * masked; the first reveal is reported through `onReveal` (for the audit log).
 */
export function SecretValue({
  label,
  value,
  secret,
  onReveal,
  onCopy,
}: {
  label: string;
  value: string;
  secret: boolean;
  onReveal: () => void;
  onCopy: () => void;
}) {
  const [shown, setShown] = useState(!secret);
  const [reported, setReported] = useState(false);

  function toggle() {
    if (!shown && !reported) {
      setReported(true);
      onReveal();
    }
    setShown((s) => !s);
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-lg bg-bg-elevated py-2.5 pl-4 pr-2">
      <dt className="text-sm text-text-tertiary break-words">{label}</dt>
      <dd className="col-start-2 row-span-2 row-start-1 flex items-center">
        {secret && (
          <button
            type="button"
            onClick={toggle}
            aria-label={shown ? `Hide ${label}` : `Show ${label}`}
            aria-pressed={shown}
            className={iconButton}
          >
            {shown ? <EyeOff size={17} /> : <Eye size={17} />}
          </button>
        )}
        <button type="button" onClick={onCopy} aria-label={`Copy ${label}`} className={iconButton}>
          <Copy size={17} />
        </button>
      </dd>
      <dd
        className={
          shown
            ? "min-w-0 break-all font-mono text-[15px] font-semibold leading-6 text-text-primary select-all"
            : "min-w-0 font-mono text-[15px] leading-6 tracking-widest text-text-tertiary select-none"
        }
        aria-label={shown ? undefined : `${label} hidden`}
      >
        {shown ? value : MASK}
      </dd>
    </div>
  );
}
