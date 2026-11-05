"use client";

// Backdrop that paints the composer text with @mention tokens highlighted,
// sitting directly behind a transparent-text <textarea>. The textarea owns all
// input/caret/selection; this layer only colors the glyphs. To stay perfectly
// aligned it MUST share the textarea's exact box metrics (font, size, leading,
// padding, wrapping) — the caller passes the same className string to both and
// keeps scrollTop in sync via the forwarded ref.

import { forwardRef } from "react";
import clsx from "clsx";

import { escapeRegExp, type MentionUser } from "../../lib/mentions";

type Props = {
  text: string;
  mentions: MentionUser[];
  /** The SAME typography/box classes applied to the textarea. */
  className?: string;
};

const MentionInputOverlay = forwardRef<HTMLDivElement, Props>(
  function MentionInputOverlay({ text, mentions, className }, ref) {
    const nodes: React.ReactNode[] = [];

    const names = Array.from(new Set(mentions.map((m) => m.displayName)))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);

    if (text && names.length > 0) {
      const re = new RegExp(`@(${names.map(escapeRegExp).join("|")})`, "g");
      let last = 0;
      let key = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) nodes.push(text.slice(last, m.index));
        nodes.push(
          // Colour only: a bolder weight makes the glyphs wider than the
          // textarea's, so everything after a mention would drift from the caret.
          <span key={`mo-${key++}`} className="text-wa-out-tick">
            {m[0]}
          </span>
        );
        last = re.lastIndex;
      }
      if (last < text.length) nodes.push(text.slice(last));
    } else {
      nodes.push(text);
    }

    return (
      <div
        ref={ref}
        aria-hidden="true"
        className={clsx(
          className,
          "pointer-events-none select-none overflow-hidden whitespace-pre-wrap break-words text-wa-text"
        )}
      >
        {nodes}
        {/* Keep the final line's height when the text ends in a newline so the
            overlay never comes up a row short of the textarea. */}
        {"​"}
      </div>
    );
  }
);

export default MentionInputOverlay;
