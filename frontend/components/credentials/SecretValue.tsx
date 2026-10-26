"use client";
import { useState } from "react";
import { Copy, Eye, EyeOff } from "lucide-react";

const MASK = "••••••••";

/**
 * One field's value with its copy button. Secret values start masked; the
 * first reveal is reported through `onReveal` (for the audit log).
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
    <div className="flex items-center gap-1 min-w-0">
      <span
        className={
          shown
            ? "flex-1 min-w-0 break-all font-mono text-[15px] leading-6 text-text-primary select-all"
            : "flex-1 min-w-0 font-mono text-[15px] leading-6 text-text-tertiary tracking-widest select-none"
        }
        aria-label={shown ? undefined : `${label} hidden`}
      >
        {shown ? value : MASK}
      </span>
      {secret && (
        <button
          type="button"
          onClick={toggle}
          aria-label={shown ? `Hide ${label}` : `Show ${label}`}
          aria-pressed={shown}
          className="shrink-0 p-2 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
        >
          {shown ? <EyeOff size={17} /> : <Eye size={17} />}
        </button>
      )}
      <button
        type="button"
        onClick={onCopy}
        aria-label={`Copy ${label}`}
        className="shrink-0 p-2 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
      >
        <Copy size={17} />
      </button>
    </div>
  );
}
