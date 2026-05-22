"use client";

/**
 * WhatsApp-style Contact Information drawer.
 *
 * Slides in from the right on desktop (420px wide); full-screen on mobile.
 * Single REST call (`GET /api/wa/company/contacts/:chatId/info`) seeds every
 * section so opening the drawer is one network round-trip. Mutations
 * (rename / tags / pin / mute / important / notes) emit socket events that
 * patch the panel + chat list in place.
 *
 * Sections:
 *   1. Identity (avatar + name + phone)
 *   2. Quick actions (rename, label, pin, mute, important)
 *   3. Media, Links and Docs (count + 12 recent thumbnails)
 *   4. Notes (uses /api/wa/company/collab/notes/:chatId)
 *   5. Chat details (created, last message, unread)
 *   6. Tags (multi-select chips)
 *   7. Live updates via contact_updated + NOTE_ADDED / NOTE_DELETED
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  X,
  Pencil,
  Image as ImageIcon,
  FileText,
  Search,
  Users,
} from "lucide-react";

import { getJSON, putJSON, mediaUrl } from "@/lib/api";
import { useSocketEvent } from "@/lib/realtime";
import { senderDisplayLabel, chatInitials } from "@/lib/sender";
import Avatar from "./Avatar";

type ContactMeta = {
  jid: string;
  name?: string | null;
  pushName?: string | null;
  verifiedName?: string | null;
  notify?: string | null;
  phone?: string | null;
  customName?: string | null;
  avatarUrl?: string | null;
  tags?: string[];
  pinned?: boolean;
  mutedUntil?: number | null;
  important?: boolean;
  updatedAt?: number;
};

type ContactInfo = {
  chatId: string;
  isGroup: boolean;
  chat: {
    name: string;
    avatarUrl: string | null;
    lastTs: number;
    lastMessage?: string;
    unread: number;
  };
  contact: ContactMeta | null;
  mediaCount: number;
  docCount: number;
  recentMedia: Array<{
    id: string;
    type: string;
    mediaUrl: string | null;
    mimetype: string | null;
    filename: string | null;
    ts: number;
  }>;
  firstMessageAt: number | null;
  lastInteractionAt: number | null;
};

type GroupParticipant = {
  jid: string;
  phoneNumber: string | null;
  displayName: string | null;
  profilePhotoUrl: string | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
};

type GroupInfo = {
  groupId: string;
  name: string | null;
  description: string | null;
  owner: string | null;
  creationTime: number | null;
  participants: GroupParticipant[];
  memberCount: number;
  messageCount: number;
  firstMessageAt: number | null;
  lastMessageAt: number | null;
  cachedAt: number;
};

export default function ContactInfoPanel({
  chatId,
  open,
  onClose,
}: {
  chatId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const [info, setInfo] = useState<ContactInfo | null>(null);
  const [groupInfo, setGroupInfo] = useState<GroupInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [memberQuery, setMemberQuery] = useState("");

  // Latest-chat ref so socket handlers ignore events for chats the user
  // already navigated away from.
  const chatIdRef = useRef<string | null>(chatId);
  chatIdRef.current = chatId;

  const reload = useCallback(async () => {
    if (!chatId) return;
    setLoading(true);
    setMemberQuery("");
    try {
      const i = await getJSON<ContactInfo>(
        `/api/wa/company/contacts/${encodeURIComponent(chatId)}/info`
      );
      if (chatIdRef.current !== chatId) return;
      setInfo(i);
      setRenameDraft(i.contact?.customName || i.chat.name || "");
      // For groups, also pull metadata (participants, admins, counts).
      // Backend refreshes from Baileys if cached row is older than 6h.
      if (i.isGroup) {
        try {
          const g = await getJSON<GroupInfo>(
            `/api/wa/company/groups/${encodeURIComponent(chatId)}/info`
          );
          if (chatIdRef.current === chatId) setGroupInfo(g);
        } catch {
          setGroupInfo(null);
        }
      } else {
        setGroupInfo(null);
      }
    } catch {
      // Endpoint missing or 503 (no company session yet) — keep panel
      // empty but rendered; the user can still close it.
    } finally {
      if (chatIdRef.current === chatId) setLoading(false);
    }
  }, [chatId]);

  useEffect(() => {
    if (open && chatId) reload();
  }, [open, chatId, reload]);

  // Socket: avatar change → patch avatarUrl in place. Subscribes to
  // both event names (`avatar:updated` spec + `contact_avatar_updated`
  // legacy alias).
  const onAvatarEvt = (e: { chatId?: string; jid?: string; profilePhotoUrl?: string | null; avatarUrl?: string | null }) => {
    const id = e?.chatId || e?.jid;
    const url = e?.profilePhotoUrl ?? e?.avatarUrl ?? null;
    if (!id || id !== chatIdRef.current) return;
    setInfo((cur) =>
      cur && cur.chatId === id
        ? {
            ...cur,
            chat: { ...cur.chat, avatarUrl: url },
            contact: cur.contact ? { ...cur.contact, avatarUrl: url } : cur.contact,
          }
        : cur
    );
  };
  useSocketEvent("avatar:updated", onAvatarEvt, []);
  useSocketEvent("contact_avatar_updated", onAvatarEvt, []);

  // Socket: contact CRM change → patch in place.
  useSocketEvent<{ chatId?: string; contact?: ContactMeta | null }>(
    "contact_updated",
    (e) => {
      const id = e?.chatId;
      if (!id || id !== chatIdRef.current) return;
      setInfo((cur) =>
        cur && cur.chatId === id ? { ...cur, contact: e.contact || cur.contact } : cur
      );
    },
    []
  );

  // Group subject/icon update OR membership change → refetch group info.
  // Cheap (single REST call); fan-out lands within seconds of the Baileys
  // event so the member list visibly updates without page reload.
  const refetchGroupInfo = useCallback(async () => {
    const id = chatIdRef.current;
    if (!id || !id.endsWith("@g.us")) return;
    try {
      const g = await getJSON<GroupInfo>(
        `/api/wa/company/groups/${encodeURIComponent(id)}/info`
      );
      if (chatIdRef.current === id) setGroupInfo(g);
    } catch {}
  }, []);
  useSocketEvent<{ groupId?: string }>(
    "group_updated",
    (e) => {
      if (!e || e.groupId !== chatIdRef.current) return;
      refetchGroupInfo();
    },
    []
  );
  useSocketEvent<{ groupId?: string }>(
    "group_members_updated",
    (e) => {
      if (!e || e.groupId !== chatIdRef.current) return;
      refetchGroupInfo();
    },
    []
  );

  async function saveRename() {
    if (!chatId) return;
    const name = renameDraft.trim().slice(0, 200);
    setRenaming(false);
    try {
      // Existing PUT route handles the rename + audit. PATCH meta also
      // accepts customName; PUT is admin-only while PATCH allows operators.
      await putJSON(
        `/api/wa/company/contacts/${encodeURIComponent(chatId)}/name`,
        { customName: name }
      );
      // Local optimistic patch; the chat:update socket fan-out also lands.
      setInfo((cur) =>
        cur
          ? {
              ...cur,
              contact: cur.contact
                ? { ...cur.contact, customName: name || null }
                : cur.contact,
            }
          : cur
      );
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.warn("[ContactInfoPanel] rename failed:", e?.message);
    }
  }

  // -------- derived display --------

  const displayName =
    info?.contact?.customName ||
    info?.contact?.name ||
    info?.chat.name ||
    "";
  const phoneLabel = info?.contact
    ? senderDisplayLabel(
        info.contact.jid,
        info.contact.customName || info.contact.name,
        info.contact.pushName
      ).phone
    : null;
  return (
    <AnimatePresence>
      {open && chatId && (
        <>
          {/* Scrim. Click outside closes the panel — both desktop and
              mobile share the same interaction. */}
          <motion.div
            key="contact-info-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 z-40 bg-[var(--scrim)]"
            onClick={onClose}
            aria-hidden
          />
          <motion.aside
            key="contact-info-panel"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className="fixed inset-y-0 right-0 z-50 w-full md:w-[420px] bg-wa-panel border-l border-wa-divider flex flex-col"
            role="dialog"
            aria-modal="true"
            aria-label="Contact information"
          >
            <header className="h-14 px-3 sm:px-4 flex items-center gap-2 border-b border-wa-divider bg-wa-header shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
                aria-label="Close"
                title="Close"
              >
                <X size={20} />
              </button>
              <h2 className="text-[15px] font-semibold text-wa-text tracking-tight">
                Contact info
              </h2>
            </header>

            <div className="flex-1 overflow-y-auto overscroll-contain">
              {/* ---- 1. Identity ---- */}
              <section className="px-6 pt-8 pb-6 flex flex-col items-center text-center bg-wa-header/40">
                <Avatar
                  src={info?.chat.avatarUrl ?? info?.contact?.avatarUrl ?? null}
                  alt={displayName}
                  initials={chatInitials(displayName)}
                  isGroup={info?.isGroup}
                  size={112}
                />
                {renaming ? (
                  <div className="mt-4 w-full max-w-xs">
                    <input
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveRename();
                        if (e.key === "Escape") setRenaming(false);
                      }}
                      autoFocus
                      className="w-full bg-wa-panel border border-wa-divider rounded-md px-3 py-2 text-[15px] text-wa-text outline-none focus:border-[var(--wa-primary)]"
                    />
                    <div className="mt-2 flex items-center justify-center gap-2">
                      <button
                        onClick={() => setRenaming(false)}
                        className="h-8 px-3 rounded-md text-sm text-wa-text-muted hover:bg-wa-hover"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={saveRename}
                        className="h-8 px-3 rounded-md text-sm bg-[var(--wa-primary)] text-[var(--wa-primary-fg)] font-semibold hover:opacity-90"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="mt-4 text-[20px] font-semibold text-wa-text tracking-tight">
                      {displayName || (info?.isGroup ? "Group" : "Unknown contact")}
                    </div>
                    {info?.isGroup ? (
                      <div className="text-[14px] text-wa-text-muted">
                        Group · {groupInfo?.memberCount ?? "…"} members
                      </div>
                    ) : (
                      phoneLabel && (
                        <div className="text-[14px] text-wa-text-muted">
                          {phoneLabel}
                        </div>
                      )
                    )}
                  </>
                )}
              </section>

              {/* ---- Quick actions — Rename only ---- */}
              {!info?.isGroup && (
                <section className="px-4 py-3 border-b border-wa-divider">
                  <button
                    type="button"
                    onClick={() => {
                      setRenameDraft(
                        info?.contact?.customName ||
                          info?.chat.name ||
                          ""
                      );
                      setRenaming(true);
                    }}
                    className="w-full flex items-center justify-center gap-2 h-10 rounded-md text-[13px] font-medium text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
                  >
                    <Pencil size={15} />
                    Rename
                  </button>
                </section>
              )}

              {/* ---- Group description ---- */}
              {info?.isGroup && (
                <section className="px-4 py-4 border-b border-wa-divider">
                  <div className="text-[13px] font-semibold text-wa-text mb-1">
                    Description
                  </div>
                  <div className="text-[13px] text-wa-text-muted whitespace-pre-wrap break-words leading-relaxed">
                    {groupInfo?.description?.trim() || "No description"}
                  </div>
                </section>
              )}

              {/* ---- Group members ---- */}
              {info?.isGroup && (
                <section className="px-4 py-4 border-b border-wa-divider">
                  <div className="flex items-baseline justify-between mb-2">
                    <div className="text-[13px] font-semibold text-wa-text">
                      Members
                    </div>
                    <div className="text-[12px] text-wa-text-muted">
                      {groupInfo?.memberCount ?? 0}
                    </div>
                  </div>
                  <div className="relative mb-2">
                    <Search
                      size={14}
                      className="absolute left-2.5 top-1/2 -translate-y-1/2 text-wa-text-muted pointer-events-none"
                    />
                    <input
                      value={memberQuery}
                      onChange={(e) => setMemberQuery(e.target.value)}
                      placeholder="Search by name or phone"
                      className="w-full bg-wa-panel border border-wa-divider rounded-md pl-8 pr-3 py-1.5 text-[13px] text-wa-text outline-none focus:border-[var(--wa-primary)]"
                    />
                  </div>
                  {groupInfo === null && (
                    <div className="text-[12px] text-wa-text-muted py-2">
                      Loading members…
                    </div>
                  )}
                  {groupInfo && (
                    <ul className="space-y-0.5">
                      {filterParticipants(
                        groupInfo.participants,
                        memberQuery
                      ).map((p) => (
                        <li
                          key={p.jid}
                          className="flex items-center gap-3 py-1.5 rounded-md hover:bg-wa-hover px-1"
                        >
                          <Avatar
                            src={p.profilePhotoUrl}
                            alt={p.displayName || p.phoneNumber || p.jid}
                            initials={chatInitials(
                              p.displayName || `+${p.phoneNumber || ""}`
                            )}
                            size={36}
                          />
                          <div className="flex-1 min-w-0">
                            <div className="text-[14px] text-wa-text truncate">
                              {p.displayName ||
                                (p.phoneNumber ? `+${p.phoneNumber}` : "Unknown")}
                            </div>
                            {p.displayName && p.phoneNumber && (
                              <div className="text-[11.5px] text-wa-text-muted truncate">
                                +{p.phoneNumber}
                              </div>
                            )}
                          </div>
                          {(p.isAdmin || p.isSuperAdmin) && (
                            <span
                              className={
                                "text-[10.5px] font-semibold px-1.5 py-0.5 rounded " +
                                (p.isSuperAdmin
                                  ? "bg-[var(--wa-primary)]/20 text-[var(--wa-primary)]"
                                  : "bg-wa-header text-wa-text-muted")
                              }
                            >
                              {p.isSuperAdmin ? "Super Admin" : "Admin"}
                            </span>
                          )}
                        </li>
                      ))}
                      {filterParticipants(
                        groupInfo.participants,
                        memberQuery
                      ).length === 0 && (
                        <li className="text-[12px] text-wa-text-muted py-2 flex items-center gap-2">
                          <Users size={14} />
                          No members match
                        </li>
                      )}
                    </ul>
                  )}
                </section>
              )}

              {/* ---- 3. Media, Links and Docs ---- */}
              <section className="px-4 py-4 border-b border-wa-divider">
                <div className="flex items-center justify-between mb-2">
                  <div className="text-[13px] font-semibold text-wa-text">
                    Media, Links and Docs
                  </div>
                  <div className="text-[12px] text-wa-text-muted">
                    {(info?.mediaCount || 0) + (info?.docCount || 0)} items
                  </div>
                </div>
                {info && info.recentMedia.length === 0 ? (
                  <div className="text-[12px] text-wa-text-muted py-2">
                    Nothing shared yet
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-1">
                    {info?.recentMedia.map((m) => (
                      <a
                        key={m.id}
                        href={
                          m.mediaUrl
                            ? mediaUrl(m.mediaUrl)
                            : `/api/wa/company/media/${encodeURIComponent(
                                info.chatId
                              )}/${encodeURIComponent(m.id)}`
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="aspect-square bg-wa-header rounded-md overflow-hidden flex items-center justify-center text-wa-text-muted hover:opacity-90 transition-opacity"
                      >
                        {m.type === "image" && m.mediaUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={mediaUrl(m.mediaUrl)}
                            alt=""
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                        ) : m.type === "document" ? (
                          <FileText size={20} />
                        ) : (
                          <ImageIcon size={20} />
                        )}
                      </a>
                    ))}
                  </div>
                )}
              </section>

              {loading && (
                <div className="px-4 py-2 text-[12px] text-wa-text-muted">
                  Loading…
                </div>
              )}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

/**
 * Filter participants by free-text query against display name + phone +
 * raw JID local-part. Case-insensitive, accepts partial digits.
 */
function filterParticipants(list: GroupParticipant[], query: string) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return list;
  const digits = q.replace(/\D/g, "");
  return list.filter((p) => {
    if (p.displayName && p.displayName.toLowerCase().includes(q)) return true;
    if (p.phoneNumber && (p.phoneNumber.includes(digits) || digits === ""))
      return true;
    if (p.jid && p.jid.toLowerCase().includes(q)) return true;
    return false;
  });
}
