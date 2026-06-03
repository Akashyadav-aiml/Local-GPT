"use client";

// Renders an Internal Note body with teammate @mentions highlighted.
//
// Highlighting is driven by the note's STRUCTURED `mentions` metadata
// (server-sanitized { userId, displayName }), not by re-parsing arbitrary text
// — so only genuine, validated mentions light up. Notes created before this
// feature (mentions == null) and notes with no mentions fall straight through
// to plain text, so existing data renders exactly as before.
//
// Styling mirrors the WhatsApp-participant mention token in ChatPanel
// (font-semibold + accent color) for visual consistency, without touching that
// code path. The parent container already applies `whitespace-pre-wrap`.

import { Fragment } from "react";

import { escapeRegExp, type MentionUser } from "../../lib/mentions";

export default function MentionRenderer({
  body,
  mentions,
}: {
  body: string;
  mentions?: MentionUser[] | null;
}) {
  if (!body) return null;
  if (!mentions || mentions.length === 0) return <>{body}</>;

  // Longest names first so "@Ann Marie" wins over "@Ann" when both are present.
  const byName = new Map<string, MentionUser>();
  for (const m of mentions) {
    if (!byName.has(m.displayName)) byName.set(m.displayName, m);
  }
  const names = Array.from(byName.keys()).sort((a, b) => b.length - a.length);
  if (names.length === 0) return <>{body}</>;

  const re = new RegExp(`@(${names.map(escapeRegExp).join("|")})`, "g");
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (m.index > last) nodes.push(<Fragment key={`t-${key}`}>{body.slice(last, m.index)}</Fragment>);
    const name = m[1];
    const user = byName.get(name);
    nodes.push(
      <span
        key={`mn-${key}`}
        title={user ? `${user.displayName} (mentioned)` : undefined}
        className="font-semibold text-wa-out-tick rounded px-0.5 hover:bg-wa-hover cursor-default"
      >
        @{name}
      </span>
    );
    key++;
    last = re.lastIndex;
  }
  if (last < body.length) nodes.push(<Fragment key={`t-${key}`}>{body.slice(last)}</Fragment>);
  return <>{nodes}</>;
}
