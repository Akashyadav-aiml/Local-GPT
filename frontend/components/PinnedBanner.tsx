"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { Pin, PinOff } from "lucide-react";
import { markedMessageText, type PinnedMessage } from "@/lib/message-marks";
import { useSelfDigits } from "@/lib/company-session";

/**
 * WhatsApp's pinned-message bar under the chat header. Shows one pin at a
 * time; with several, the bars on the left show which one, and a tap jumps to
 * the shown message and moves the bar on to the next pin, as WhatsApp does.
 */
export default function PinnedBanner({
  pins,
  isGroup,
  onJump,
  onUnpin,
}: {
  pins: PinnedMessage[];
  isGroup: boolean;
  onJump: (messageId: string) => void;
  /** Writers only; absent hides the unpin button. */
  onUnpin?: (messageId: string) => void;
}) {
  const selfDigits = useSelfDigits();
  const [index, setIndex] = useState(0);
  useEffect(() => {
    setIndex((i) => (i < pins.length ? i : 0));
  }, [pins.length]);

  if (!pins.length) return null;
  const pin = pins[Math.min(index, pins.length - 1)];
  const text = pin.found ? markedMessageText(pin, selfDigits) : "Pinned message";
  const who = !pin.found ? null : pin.fromMe ? "You" : isGroup ? pin.senderName : null;

  return (
    <div className="shrink-0 flex items-center gap-2 pl-3 pr-1.5 py-1.5 bg-wa-header border-b border-wa-divider">
      {pins.length > 1 ? (
        <div className="flex flex-col gap-0.5 self-stretch py-0.5" aria-hidden>
          {pins.map((p, i) => (
            <span
              key={p.messageId}
              className={clsx(
                "w-[3px] flex-1 rounded-full",
                i === index ? "bg-wa-text" : "bg-wa-text-muted/40"
              )}
            />
          ))}
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => {
          onJump(pin.messageId);
          if (pins.length > 1) setIndex((i) => (i + 1) % pins.length);
        }}
        className="flex-1 min-w-0 flex items-center gap-2.5 text-left rounded-md px-1 py-1 hover:bg-wa-hover transition-colors"
        title={pin.pinnedBy ? `Pinned by ${pin.pinnedBy}` : "Pinned message"}
        aria-label={`Pinned message ${index + 1} of ${pins.length}: ${text}`}
      >
        <Pin size={16} className="shrink-0 text-wa-text-muted rotate-45" />
        <span className="min-w-0 truncate text-[13.5px] text-wa-text">
          {who ? <span className="text-wa-text-muted">{who}: </span> : null}
          {text}
        </span>
      </button>
      {onUnpin ? (
        <button
          type="button"
          onClick={() => onUnpin(pin.messageId)}
          className="shrink-0 min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
          title="Unpin for everyone"
          aria-label="Unpin message"
        >
          <PinOff size={17} />
        </button>
      ) : null}
    </div>
  );
}
