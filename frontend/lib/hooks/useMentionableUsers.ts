// Shared types + filtering for the @mention pickers, plus a full-portal-roster
// hook. The picker has THREE possible data sources, all producing the same
// `MentionCandidate` shape so the dropdown + composer wiring are source-agnostic:
//   - useMentionableUsers   → every enabled portal user (full roster)
//   - useChatMembers        → portal teammates active in a chat
//   - useGroupParticipants  → the WhatsApp group's actual participants
//
// A candidate may or may not map to a portal account: WhatsApp group
// participants have no `userId` (they're external contacts), so it's optional.

import { useCallback, useEffect, useMemo, useState } from "react";

import { listPresence, type PresenceRow } from "../presence";

export type MentionCandidate = {
  /** Stable unique id for React keys + listbox option ids ("u:<id>" / "p:<jid>"). */
  key: string;
  /** Portal user id — absent for WhatsApp group participants (external contacts). */
  userId?: number;
  displayName: string;
  /** Secondary line: portal role ("Admin"/"Employee") or "Group admin". */
  subtitle?: string | null;
  photoUrl: string | null;
  /** Presence dot: shown only when defined (participants have unknown presence). */
  online?: boolean;
  /** Extra text to match against while filtering (username / phone). */
  searchText?: string | null;
  /** WhatsApp participant JID — present for group-member candidates; drives
   *  real WhatsApp mention metadata on send. Absent for portal-user candidates. */
  mentionJid?: string;
};

/**
 * Rank a candidate list against a query: startsWith matches before substring
 * matches, across display name / searchText / subtitle. Shared by all three
 * picker hooks so they behave identically.
 */
export function filterMentionCandidates(
  rows: MentionCandidate[],
  query: string,
  limit = 10
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows.slice(0, limit);
  const scored: Array<{ c: MentionCandidate; score: number }> = [];
  for (const c of rows) {
    const fields = [c.displayName, c.searchText || "", c.subtitle || ""];
    let best = -1;
    for (const f of fields) {
      const idx = f.toLowerCase().indexOf(q);
      if (idx === -1) continue;
      const s = idx === 0 ? 0 : 1; // 0 = startsWith (highest), 1 = substring
      if (best === -1 || s < best) best = s;
    }
    if (best !== -1) scored.push({ c, score: best });
  }
  scored.sort(
    (a, b) => a.score - b.score || a.c.displayName.localeCompare(b.c.displayName)
  );
  return scored.slice(0, limit).map((s) => s.c);
}

function roleLabel(role: PresenceRow["role"]): string {
  return role === "admin" ? "Admin" : role === "operator" ? "Employee" : "Viewer";
}

let _cache: MentionCandidate[] | null = null;
let _inflight: Promise<MentionCandidate[]> | null = null;

function toCandidate(r: PresenceRow): MentionCandidate {
  return {
    key: `u:${r.user_id}`,
    userId: r.user_id,
    displayName: r.employee_name || r.username,
    subtitle: roleLabel(r.role),
    photoUrl: r.photo_url,
    online: r.status === "online",
    searchText: r.username,
  };
}

async function loadOnce(): Promise<MentionCandidate[]> {
  if (_cache) return _cache;
  if (!_inflight) {
    _inflight = listPresence()
      .then((rows) => {
        _cache = rows.filter((r) => r.enabled).map(toCandidate);
        return _cache;
      })
      .catch(() => {
        _inflight = null; // allow a later retry
        return [];
      });
  }
  return _inflight;
}

/**
 * Full enabled-portal roster: the ticket note picker (TicketNoteForm). The
 * chat's Internal Notes use the chat-scoped `useChatMembers`, the composer
 * `useGroupParticipants`. `ready` flips true once the roster has loaded.
 */
export function useMentionableUsers() {
  const [rows, setRows] = useState<MentionCandidate[]>(_cache || []);
  const [ready, setReady] = useState<boolean>(!!_cache);

  useEffect(() => {
    let alive = true;
    loadOnce().then((list) => {
      if (!alive) return;
      setRows(list);
      setReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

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
