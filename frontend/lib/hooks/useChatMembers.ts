// Supplies the @mention picker with the teammates who are MEMBERS of the
// current conversation — i.e. agents who have actually worked this chat
// (claimed / replied / noted / had activity). Scoped per chat via the
// additive GET /api/wa/company/collab/chat-members/:chatId endpoint, NOT the
// whole portal directory.
//
// Drop-in replacement for `useMentionableUsers`: returns the same
// { ready, filter, nameSet } shape so the composer + notes pickers swap
// without other changes.

import { useCallback, useEffect, useMemo, useState } from "react";

import { getJSON } from "../api";
import {
  filterMentionCandidates,
  type MentionCandidate,
} from "./useMentionableUsers";

type ChatMemberRow = {
  userId: number;
  displayName: string;
  username: string;
  role: "admin" | "operator" | "viewer";
  photoUrl: string | null;
  status: "online" | "away" | "offline";
};

function toCandidate(r: ChatMemberRow): MentionCandidate {
  const subtitle =
    r.role === "admin" ? "Admin" : r.role === "operator" ? "Employee" : "Viewer";
  return {
    key: `u:${r.userId}`,
    userId: r.userId,
    displayName: r.displayName,
    subtitle,
    photoUrl: r.photoUrl,
    online: r.status === "online",
    searchText: r.username,
  };
}

export function useChatMembers(chatId: string | null) {
  const [rows, setRows] = useState<MentionCandidate[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setRows([]);
    setReady(false);
    if (!chatId) return;
    let alive = true;
    getJSON<ChatMemberRow[]>(
      `/api/wa/company/collab/chat-members/${encodeURIComponent(chatId)}`
    )
      .then((list) => {
        if (!alive) return;
        setRows(Array.isArray(list) ? list.map(toCandidate) : []);
        setReady(true);
      })
      .catch(() => {
        if (alive) setReady(true); // fail-soft: empty picker, never throws
      });
    return () => {
      alive = false;
    };
  }, [chatId]);

  const nameSet = useMemo(
    () => new Set(rows.map((r) => r.displayName).filter(Boolean)),
    [rows]
  );

  const filter = useCallback(
    (query: string, limit = 10): MentionCandidate[] =>
      filterMentionCandidates(rows, query, limit),
    [rows]
  );

  return { ready, filter, nameSet };
}
