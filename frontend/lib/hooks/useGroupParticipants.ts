// WhatsApp-style group mentions: supplies the composer @mention picker with the
// members of the current WhatsApp group, with resolved names + valid JIDs.
//
// Source = GET /api/wa/company/groups/:groupId/mention-members: people who have
// sent messages in the group first, then every other participant from group
// metadata (resolved like the group-info drawer), so a member who has never
// posted can still be tagged. For 1-to-1 chats (not "@g.us") the picker is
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

/** Picker key of WhatsApp's "@all" (tags every group member). */
export const MENTION_ALL_KEY = "all";

// "@all" heads the group picker. No JID: the backend sees the "@all" word in
// a group text and sets WhatsApp's mention-everyone flag itself. Being in the
// candidate list also puts "all" in `nameSet`, so bubbles highlight "@all".
const MENTION_ALL: MentionCandidate = {
  key: MENTION_ALL_KEY,
  displayName: "all",
  subtitle: "Mention everyone in this group",
  photoUrl: null,
  searchText: "everyone",
};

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
        setRows([MENTION_ALL, ...arr.map(toCandidate).filter((c): c is MentionCandidate => !!c)]);
        setReady(true);
      })
      .catch(() => {
        // Fail-soft: members unknown, but "@all" needs none.
        if (!alive) return;
        setRows([MENTION_ALL]);
        setReady(true);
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
