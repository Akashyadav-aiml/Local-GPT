// WhatsApp-style group mentions: supplies the composer @mention picker with the
// real members of the current WhatsApp group — the people who have actually
// sent messages in it, with their resolved names + valid participant JIDs.
//
// Source = GET /api/wa/company/groups/:groupId/mention-members (message senders).
// We deliberately do NOT use group_metadata.participants: in practice it is
// frequently incomplete and LID-only with unresolved names, so it can't offer a
// named, JID-bearing "Akash Yadav". For 1-to-1 chats (not "@g.us") the picker is
// empty by design — mentions only make sense inside groups.

import { useCallback, useEffect, useMemo, useState } from "react";

import { getJSON } from "../api";
import {
  filterMentionCandidates,
  type MentionCandidate,
} from "./useMentionableUsers";

type GroupMember = {
  jid: string;
  displayName: string | null;
  phoneNumber: string | null;
  profilePhotoUrl: string | null;
};

function isGroupChat(chatId: string | null): chatId is string {
  return !!chatId && chatId.endsWith("@g.us");
}

function toCandidate(p: GroupMember): MentionCandidate | null {
  const name = p.displayName || (p.phoneNumber ? `+${p.phoneNumber}` : null);
  if (!name) return null; // can't @ a nameless member
  return {
    key: `p:${p.jid}`,
    // No userId — a WhatsApp member is an external contact, not a portal
    // account. The composer therefore won't fire a teammate notification.
    displayName: name,
    photoUrl: p.profilePhotoUrl,
    // online intentionally undefined → no presence dot for participants.
    searchText: p.phoneNumber,
    // The participant JID — sent back on mention so WhatsApp tags them for real.
    mentionJid: p.jid,
  };
}

export function useGroupParticipants(chatId: string | null) {
  const [rows, setRows] = useState<MentionCandidate[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setRows([]);
    setReady(false);
    if (!isGroupChat(chatId)) {
      // 1-to-1 chat → no group members → empty picker (no dropdown).
      setReady(true);
      return;
    }
    let alive = true;
    getJSON<GroupMember[]>(
      `/api/wa/company/groups/${encodeURIComponent(chatId)}/mention-members`
    )
      .then((list) => {
        if (!alive) return;
        const arr = Array.isArray(list) ? list : [];
        setRows(arr.map(toCandidate).filter((c): c is MentionCandidate => !!c));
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

  // digits → display name, so the bubble can resolve an "@<number>" mention
  // token (the WhatsApp wire form) back to the member's name at render time.
  const byDigits = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) {
      if (!r.mentionJid || !r.displayName) continue;
      const digits = r.mentionJid.split("@")[0];
      if (digits) m.set(digits, r.displayName);
    }
    return m;
  }, [rows]);

  const filter = useCallback(
    (query: string, limit = 10): MentionCandidate[] =>
      filterMentionCandidates(rows, query, limit),
    [rows]
  );

  return { ready, filter, nameSet, byDigits };
}
