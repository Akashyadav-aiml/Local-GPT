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
 *   2.5 Groups in common (1:1 chats: which client groups this person is in)
 *   3. Media, Links and Docs (count + 12 recent thumbnails)
 *   4. Notes (uses /api/wa/company/collab/notes/:chatId)
 *   5. Chat details (created, last message, unread)
 *   6. Tags (multi-select chips)
 *   7. Live updates via contact_updated + NOTE_ADDED / NOTE_DELETED
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import clsx from "clsx";
import {
  X,
  Pencil,
  Download,
  Image as ImageIcon,
  FileText,
  Search,
  Users,
  StickyNote,
  Trash2,
  Activity as ActivityIcon,
  Lock,
  Unlock,
  MessageSquare,
  Eye,
  User,
  Star,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";

import { getJSON, postJSON, putJSON, mediaUrl, postForDownloadLink } from "@/lib/api";
import { useSocketEvent } from "@/lib/realtime";
import { senderDisplayLabel, chatInitials, formatPhoneNumber } from "@/lib/sender";
import {
  getActiveMentionQuery,
  applyMention,
  reconcileMentions,
  type MentionUser,
} from "@/lib/mentions";
import { type MentionCandidate } from "@/lib/hooks/useMentionableUsers";
import { useChatMembers } from "@/lib/hooks/useChatMembers";
import { useNotification } from "@/lib/notification-context";
import { useAuth } from "./AuthGate";
import Avatar from "./Avatar";
import MentionDropdown from "./mentions/MentionDropdown";
import MentionRenderer from "./mentions/MentionRenderer";
import { Skeleton } from "./ui/Skeleton";
import { MediaViewerProvider, useMediaViewer, type ViewerItem } from "./MediaViewer";
import { useCompanySession } from "@/lib/company-session";
import { openDownload, saveBlob } from "@/lib/native/save-file";
import { isNativeApp } from "@/lib/native/capacitor";

type InternalNote = {
  id: number;
  chatId: string;
  userId: number;
  userName: string | null;
  body: string;
  mentions?: MentionUser[] | null;
  createdAt: number;
  updatedAt: number;
};

type ActivityRow = {
  id: number;
  sessionId: string;
  chatId: string | null;
  userId: number;
  userName: string | null;
  role: string | null;
  kind: string;
  payload: any;
  createdAt: number;
};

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
  recentDocs?: Array<{
    id: string;
    type: string;
    mediaUrl: string | null;
    mimetype: string | null;
    filename: string | null;
    ts: number;
  }>;
  recentLinks?: Array<{ id: string; url: string; body: string | null; ts: number }>;
  linkCount?: number;
  firstMessageAt: number | null;
  lastInteractionAt: number | null;
};

type GroupParticipant = {
  jid: string;
  pnJid: string | null;
  phoneNumber: string | null;
  displayName: string | null;
  profilePhotoUrl: string | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  /** The company number itself — labelled "You", as in WhatsApp. */
  isSelf?: boolean;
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

/** A group this person shares with the company account (GET /contacts/:chatId/groups). */
type CommonGroup = {
  groupId: string;
  name: string | null;
  avatarUrl: string | null;
  memberCount: number;
  /** This person is an admin of the group. */
  isAdmin: boolean;
};

// Rows shown before "See all"; a client's staff are usually in one or two groups.
const COMMON_GROUPS_PREVIEW = 5;

export default function ContactInfoPanel({
  chatId,
  open,
  onClose,
  fallbackName = null,
  fallbackAvatarUrl = null,
  onOpenMemberChat,
  onOpenStarred,
  onOpenGroup,
}: {
  chatId: string | null;
  open: boolean;
  onClose: () => void;
  /** Name the chat list already resolved — used until (or instead of) /info. */
  fallbackName?: string | null;
  fallbackAvatarUrl?: string | null;
  /** Group member tapped → open their 1:1 chat; `showInfo` also opens their
   *  Contact info ("View" vs "Message", as in WhatsApp). */
  onOpenMemberChat?: (jid: string, showInfo: boolean) => void;
  /** "Starred messages" row: show this user's starred messages in the chat. */
  onOpenStarred?: () => void;
  /** A row under "Groups in common" tapped → open that group chat. */
  onOpenGroup?: (groupId: string) => void;
}) {
  const [info, setInfo] = useState<ContactInfo | null>(null);
  const [groupInfo, setGroupInfo] = useState<GroupInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [memberQuery, setMemberQuery] = useState("");
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  // Renaming a contact: admins and employees (PUT /contacts/:chatId/name); viewers only read.
  const canRename = isAdmin || user?.role === "operator";
  const [editingMemberJid, setEditingMemberJid] = useState<string | null>(null);
  const [memberNameDraft, setMemberNameDraft] = useState("");
  const [savingMember, setSavingMember] = useState(false);
  // Group member whose Message / View menu is open (keyed by participant jid).
  const [memberMenuJid, setMemberMenuJid] = useState<string | null>(null);
  // "Groups in common" for a 1:1 chat: null while loading, "error" on failure.
  const [commonGroups, setCommonGroups] = useState<CommonGroup[] | "error" | null>(null);
  const [showAllGroups, setShowAllGroups] = useState(false);

  // Esc closes the member menu, not the drawer: the widget's window-level Esc
  // closes the drawer unless something claimed the key first.
  useEffect(() => {
    if (!memberMenuJid) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMemberMenuJid(null);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [memberMenuJid]);

  // Latest-chat ref so socket handlers ignore events for chats the user
  // already navigated away from.
  const chatIdRef = useRef<string | null>(chatId);
  chatIdRef.current = chatId;

  const reload = useCallback(async () => {
    if (!chatId) return;
    setLoading(true);
    setInfoError(null);
    setMemberQuery("");
    setEditingMemberJid(null);
    setMemberMenuJid(null);
    setCommonGroups(null);
    setShowAllGroups(false);
    // Which groups this person is in, so an agent can tell which client a
    // private message comes from. Postgres only, no WhatsApp traffic, and
    // independent of /info so one failing doesn't leave the other loading.
    if (!chatId.endsWith("@g.us")) {
      getJSON<{ groups: CommonGroup[] }>(
        `/api/wa/company/contacts/${encodeURIComponent(chatId)}/groups`
      )
        .then(({ groups }) => {
          if (chatIdRef.current === chatId) setCommonGroups(groups);
        })
        .catch(() => {
          if (chatIdRef.current === chatId) setCommonGroups("error");
        });
    }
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
    } catch (e: any) {
      // Endpoint missing or 503 (no company session yet) — keep the panel
      // rendered so the user can still close it. Previously this was a bare
      // `catch {}`, which meant a failed request was indistinguishable from
      // an empty chat: the header read "Unknown contact" and every tab said
      // "nothing yet", with no clue that a fetch had failed. The fallbacks
      // above now cover the header; this records the cause.
      if (chatIdRef.current === chatId) setInfoError(e?.message || "failed");
      // eslint-disable-next-line no-console
      console.warn("[ContactInfo] /info failed", chatId, e?.message);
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
    } catch (e: unknown) {
      // Say so instead of leaving the old name up as if it had saved.
      toast.error(e instanceof Error && e.message ? `Couldn't rename: ${e.message}` : "Couldn't rename the contact.");
    }
  }

  // Admin-only per-member custom name inside a group. Renames ANY member —
  // including "Unknown" members known only by a privacy LID — via the
  // group-member route, which resolves the LID/PN duality server-side so the
  // label shows in the member list now and on that person's chat bubbles once
  // they message (see backend applyMemberCustomName + _cacheLid).
  async function saveMemberName(memberJid: string) {
    if (!chatId) return;
    const name = memberNameDraft.trim().slice(0, 200);
    setSavingMember(true);
    try {
      await putJSON(
        `/api/wa/company/groups/${encodeURIComponent(
          chatId
        )}/members/${encodeURIComponent(memberJid)}/name`,
        { customName: name }
      );
      setEditingMemberJid(null);
      if (name) {
        // Optimistic: reflect the new custom name in the list immediately.
        setGroupInfo((cur) =>
          cur
            ? {
                ...cur,
                participants: cur.participants.map((x) =>
                  x.jid === memberJid ? { ...x, displayName: name } : x
                ),
              }
            : cur
        );
      } else {
        // Cleared — re-resolve so the saved/push name comes back.
        await refetchGroupInfo();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // eslint-disable-next-line no-console
      console.warn("[ContactInfoPanel] member rename failed:", msg);
    } finally {
      setSavingMember(false);
    }
  }

  // -------- derived display --------

  // Resolution order, most-specific first. The contact rungs mirror the chat
  // list's `display_name` (getAllChats in backend/db.js): admin rename, their
  // own WhatsApp name, the address-book name, verified, notify. This header
  // used to put the address-book name first, so one chat showed two names
  // (list "Unnati", Contact info "Unnatiii"). The last two rungs are what
  // keep "Unknown contact" off the screen: the name the chat list already
  // resolved, then the phone number derived from the JID.
  const displayName =
    info?.contact?.customName ||
    info?.contact?.pushName ||
    info?.contact?.name ||
    info?.contact?.verifiedName ||
    info?.contact?.notify ||
    info?.chat.name ||
    fallbackName ||
    (chatId && !chatId.endsWith("@g.us")
      ? formatPhoneNumber(chatId.split("@")[0]) || ""
      : "") ||
    "";
  const phoneLabel = info?.contact
    ? senderDisplayLabel(
        info.contact.jid,
        info.contact.customName || info.contact.name,
        info.contact.pushName
      ).phone
    : null;
  // Groups are collaborative chats, not customer tickets — the whole
  // support workflow (claim/status/mute/notes/activity) is hidden for them.
  // JID suffix is the sync source of truth so we don't flash the workflow
  // on first paint before `info` resolves; `info.isGroup` is the
  // backend-authoritative confirmation once it's in.
  const isGroup =
    info?.isGroup ?? (chatId ? chatId.endsWith("@g.us") : false);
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
                  src={
                    info?.chat.avatarUrl ??
                    info?.contact?.avatarUrl ??
                    fallbackAvatarUrl ??
                    null
                  }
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
                      {displayName || (info?.isGroup ? "Group" : "Contact")}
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

              {onOpenStarred && (
                <section className="border-b border-wa-divider">
                  <button
                    type="button"
                    onClick={onOpenStarred}
                    className="w-full flex items-center gap-3 px-6 py-3.5 text-left text-[14px] text-wa-text hover:bg-wa-hover transition-colors"
                  >
                    <Star size={18} className="text-wa-text-muted" />
                    <span className="flex-1">Starred messages</span>
                    <ChevronRight size={18} className="text-wa-text-muted" />
                  </button>
                </section>
              )}

              {/* ---- Quick actions — Rename only ---- */}
              {!info?.isGroup && canRename && (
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

              {/* ---- Groups in common (1:1 chats) ---- */}
              {!isGroup && (
                <CommonGroupsSection
                  groups={commonGroups}
                  showAll={showAllGroups}
                  onShowAll={() => setShowAllGroups(true)}
                  onOpen={onOpenGroup}
                />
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
                    <ul className="space-y-1 py-1">
                      {Array.from({ length: 5 }).map((_, i) => (
                        <li key={i} className="flex items-center gap-2 px-1 py-1">
                          <Skeleton className="w-8 h-8 rounded-full shrink-0" />
                          <div className="flex-1 min-w-0 space-y-1">
                            <Skeleton className="h-3 w-28" />
                            <Skeleton className="h-2.5 w-20" />
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {groupInfo && (
                    <ul className="space-y-0.5">
                      {filterParticipants(
                        groupInfo.participants,
                        memberQuery
                      ).map((p) => {
                        const renameJid = p.jid;
                        const isEditing = editingMemberJid === renameJid;
                        const who = resolveMemberIdentity(p);
                        // WhatsApp: tapping a member offers "Message" and
                        // "View". Needs their phone JID (a hidden-number
                        // member can't be messaged) and is off for "You".
                        const memberJid = p.pnJid;
                        const canOpen =
                          !!onOpenMemberChat && !!memberJid && !p.isSelf && !isEditing;
                        const openMenu = () => setMemberMenuJid(p.jid);
                        return (
                          <li
                            key={p.jid}
                            className={clsx(
                              "group relative flex items-center gap-3 py-1.5 rounded-md hover:bg-wa-hover px-1",
                              canOpen && "cursor-pointer"
                            )}
                            {...(canOpen && {
                              role: "button",
                              tabIndex: 0,
                              "aria-haspopup": "menu" as const,
                              "aria-expanded": memberMenuJid === p.jid,
                              onClick: openMenu,
                              onKeyDown: (e: React.KeyboardEvent) => {
                                if (e.target !== e.currentTarget) return;
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openMenu();
                                }
                              },
                            })}
                          >
                            <Avatar
                              src={p.profilePhotoUrl}
                              alt={who.primary}
                              initials={who.initials}
                              size={36}
                            />
                            {isEditing ? (
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5">
                                <input
                                  value={memberNameDraft}
                                  onChange={(e) =>
                                    setMemberNameDraft(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter")
                                      saveMemberName(renameJid);
                                    if (e.key === "Escape")
                                      setEditingMemberJid(null);
                                  }}
                                  autoFocus
                                  maxLength={200}
                                  placeholder="Custom name"
                                  className="flex-1 min-w-0 bg-wa-panel border border-wa-divider rounded-md px-2 py-1 text-[13px] text-wa-text outline-none focus:border-[var(--wa-primary)]"
                                />
                                <button
                                  type="button"
                                  onClick={() => saveMemberName(renameJid)}
                                  disabled={savingMember}
                                  className="h-7 px-2 rounded-md text-[12px] font-semibold bg-[var(--wa-primary)] text-[var(--wa-primary-fg)] hover:opacity-90 disabled:opacity-50 shrink-0"
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingMemberJid(null)}
                                  className="h-7 px-2 rounded-md text-[12px] text-wa-text-muted hover:bg-wa-hover shrink-0"
                                >
                                  Cancel
                                </button>
                                </div>
                                {p.phoneNumber && (
                                  <div className="mt-1 text-[11px] text-wa-text-muted truncate">
                                    {formatPhoneNumber(p.phoneNumber)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <>
                                <div className="flex-1 min-w-0">
                                  <div
                                    className={
                                      "text-[14px] truncate " +
                                      (who.hasIdentity
                                        ? "text-wa-text"
                                        : // No name and no number: WhatsApp gave
                                          // us only a privacy alias. Muted so it
                                          // reads as "not yet known" rather than
                                          // as somebody's actual name.
                                          "text-wa-text-muted italic")
                                    }
                                  >
                                    {who.primary}
                                  </div>
                                  {who.secondary && (
                                    <div className="text-[11.5px] text-wa-text-muted truncate">
                                      {who.secondary}
                                    </div>
                                  )}
                                </div>
                                {(p.isAdmin || p.isSuperAdmin) && (
                                  <span
                                    className={
                                      "text-[10.5px] font-semibold px-1.5 py-0.5 rounded shrink-0 " +
                                      (p.isSuperAdmin
                                        ? "bg-[var(--wa-primary)]/20 text-[var(--wa-primary)]"
                                        : "bg-wa-header text-wa-text-muted")
                                    }
                                  >
                                    {p.isSuperAdmin ? "Super Admin" : "Admin"}
                                  </span>
                                )}
                                {isAdmin && renameJid && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setEditingMemberJid(renameJid);
                                      setMemberNameDraft(p.displayName || "");
                                    }}
                                    className="shrink-0 min-w-8 min-h-8 inline-flex items-center justify-center rounded-full text-wa-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-wa-hover hover:text-wa-text transition-opacity"
                                    aria-label="Set custom name"
                                    title="Set custom name"
                                  >
                                    <Pencil size={14} />
                                  </button>
                                )}
                              </>
                            )}
                            {canOpen && memberJid && memberMenuJid === p.jid && (
                              <>
                                {/* Click-away layer; stopPropagation keeps the
                                    click from reaching the row and reopening. */}
                                <div
                                  className="fixed inset-0 z-40 cursor-default"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setMemberMenuJid(null);
                                  }}
                                />
                                <div
                                  role="menu"
                                  onClick={(e) => e.stopPropagation()}
                                  className="absolute right-2 top-full -mt-1 z-50 min-w-[200px] max-w-[calc(100%-1rem)] overflow-hidden rounded-xl border border-border-subtle bg-bg-elevated py-1 shadow-lg animate-[wa-menu-in_120ms_ease-out]"
                                >
                                  <button
                                    type="button"
                                    role="menuitem"
                                    autoFocus
                                    onClick={() => {
                                      setMemberMenuJid(null);
                                      onOpenMemberChat?.(memberJid, false);
                                    }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2 text-left text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors"
                                  >
                                    <MessageSquare size={16} className="opacity-80 shrink-0" />
                                    <span className="truncate">Message {who.primary}</span>
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setMemberMenuJid(null);
                                      onOpenMemberChat?.(memberJid, true);
                                    }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2 text-left text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors"
                                  >
                                    <User size={16} className="opacity-80 shrink-0" />
                                    <span className="truncate">View {who.primary}</span>
                                  </button>
                                </div>
                              </>
                            )}
                          </li>
                        );
                      })}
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
              <MediaLinksDocs info={info} error={infoError} />

              {/* ---- 3.3 Support workflow (Phase 2A) ---- */}
              {!isGroup && <SupportWorkflow chatId={chatId} />}

              {/* ---- 3.4 Customer profile (Phase 2B) ---- */}
              {!info?.isGroup && <CustomerProfileSection chatId={chatId} />}

              {/* ---- 3.5 Per-chat mute (Phase 1D.6) ---- */}
              {!isGroup && <PerChatMute chatId={chatId} />}

              {/* ---- 4. Internal notes ---- */}
              {!isGroup && <CollabNotes chatId={chatId} />}

              {/* ---- 5. Activity feed ---- */}
              {!isGroup && <CollabActivity chatId={chatId} />}

              {loading && (
                <div className="px-4 py-2 space-y-2">
                  <Skeleton className="h-3 w-32" />
                  <Skeleton className="h-3 w-24" />
                </div>
              )}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

// ---------- Groups in common ----------
// The groups a 1:1 contact shares with the company account, as in WhatsApp's
// Contact info: tells an agent which client a private message comes from.
// A row opens that group chat.

function CommonGroupsSection({
  groups,
  showAll,
  onShowAll,
  onOpen,
}: {
  groups: CommonGroup[] | "error" | null;
  showAll: boolean;
  onShowAll: () => void;
  onOpen?: (groupId: string) => void;
}) {
  const list = Array.isArray(groups) ? groups : [];
  const shown = showAll ? list : list.slice(0, COMMON_GROUPS_PREVIEW);
  return (
    <section className="px-4 py-4 border-b border-wa-divider">
      <div className="flex items-baseline justify-between mb-2">
        <div className="text-[13px] font-semibold text-wa-text">Groups in common</div>
        {list.length > 0 && <div className="text-[12px] text-wa-text-muted">{list.length}</div>}
      </div>
      {groups === null && (
        <ul className="space-y-1 py-1">
          {Array.from({ length: 2 }).map((_, i) => (
            <li key={i} className="flex items-center gap-3 px-1 py-1">
              <Skeleton className="w-9 h-9 rounded-full shrink-0" />
              <div className="flex-1 min-w-0 space-y-1">
                <Skeleton className="h-3 w-36" />
                <Skeleton className="h-2.5 w-16" />
              </div>
            </li>
          ))}
        </ul>
      )}
      {groups === "error" && (
        <div className="text-[12px] text-wa-text-muted">Couldn&apos;t load groups. Reopen to try again.</div>
      )}
      {Array.isArray(groups) && groups.length === 0 && (
        <div className="text-[12px] text-wa-text-muted flex items-center gap-2">
          <Users size={14} />
          No groups in common
        </div>
      )}
      {shown.length > 0 && (
        <ul className="space-y-0.5">
          {shown.map((g) => {
            const name = g.name || "Group";
            return (
              <li key={g.groupId}>
                <button
                  type="button"
                  disabled={!onOpen}
                  onClick={() => onOpen?.(g.groupId)}
                  className="w-full flex items-center gap-3 py-1.5 px-1 rounded-md text-left hover:bg-wa-hover disabled:hover:bg-transparent transition-colors"
                >
                  <Avatar src={g.avatarUrl} alt={name} initials={chatInitials(name)} isGroup size={36} />
                  <div className="flex-1 min-w-0">
                    <div className="text-[14px] text-wa-text truncate">{name}</div>
                    <div className="text-[11.5px] text-wa-text-muted truncate">
                      {g.memberCount} {g.memberCount === 1 ? "member" : "members"}
                    </div>
                  </div>
                  {g.isAdmin && (
                    <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded shrink-0 bg-wa-header text-wa-text-muted">
                      Admin
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {!showAll && list.length > COMMON_GROUPS_PREVIEW && (
        <button
          type="button"
          onClick={onShowAll}
          className="mt-1 w-full h-9 rounded-md text-[13px] font-medium text-[var(--wa-primary)] hover:bg-wa-hover transition-colors"
        >
          See all {list.length}
        </button>
      )}
    </section>
  );
}

// ---------- Internal notes ----------
// Operator+admin notes attached to a chat, visible to other agents only —
// never sent to WhatsApp. Live-updated via NOTE_ADDED / NOTE_DELETED socket
// events broadcast by collab-routes.js. Backend stack: requireAuth +
// requireRole("admin","operator") + requireCsrf.

const NOTE_MENTION_LISTBOX = "note-mentions";

function CollabNotes({ chatId }: { chatId: string | null }) {
  const { user } = useAuth();
  const [notes, setNotes] = useState<InternalNote[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const canWrite = user?.role === "admin" || user?.role === "operator";

  // Unseen @mentions for this chat (from the note:mention socket channel).
  const { mentionUnreadByChat, clearMentionUnread } = useNotification();
  const mentionUnread = chatId ? mentionUnreadByChat.get(chatId) || 0 : 0;

  // ----- @mention picker state (Internal Notes only) -----
  const taRef = useRef<HTMLTextAreaElement>(null);
  const { filter: filterMentions } = useChatMembers(chatId);
  // The active `@token` (query + start offset) immediately before the caret.
  const [mentionTok, setMentionTok] = useState<{ query: string; start: number } | null>(
    null
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  // Teammates inserted while composing — reconciled against the final text on
  // submit so a deleted @name drops out of the metadata.
  const [tracked, setTracked] = useState<MentionUser[]>([]);

  const mentionCandidates = useMemo<MentionCandidate[]>(
    () => (mentionTok ? filterMentions(mentionTok.query, 10) : []),
    [mentionTok, filterMentions]
  );
  const mentionOpen = mentionCandidates.length > 0;

  const syncMention = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) {
      setMentionTok(null);
      return;
    }
    const tok = getActiveMentionQuery(el.value, el.selectionStart ?? el.value.length);
    setMentionTok(tok);
    setMentionIndex(0);
  }, []);

  const selectMention = useCallback(
    (c: MentionCandidate) => {
      const el = taRef.current;
      if (!el || !mentionTok) return;
      const caret = el.selectionStart ?? el.value.length;
      const { text, caret: newCaret } = applyMention(
        el.value,
        { start: mentionTok.start, caret },
        { userId: c.userId, displayName: c.displayName }
      );
      const clipped = text.slice(0, 4000);
      setDraft(clipped);
      setTracked((cur) =>
        cur.some((m) => m.userId === c.userId)
          ? cur
          : [...cur, { userId: c.userId, displayName: c.displayName }]
      );
      setMentionTok(null);
      // Restore focus + caret after React commits the new value.
      requestAnimationFrame(() => {
        const node = taRef.current;
        if (!node) return;
        node.focus();
        const pos = Math.min(newCaret, node.value.length);
        node.setSelectionRange(pos, pos);
      });
    },
    [mentionTok]
  );

  function onNoteKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!mentionOpen) return; // dropdown closed → textarea behaves exactly as before
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setMentionIndex((i) => (i + 1) % mentionCandidates.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const pick = mentionCandidates[mentionIndex];
      if (pick) selectMention(pick);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setMentionTok(null);
    }
  }

  // Load on chat change.
  useEffect(() => {
    setNotes([]);
    if (!chatId) return;
    let alive = true;
    getJSON<InternalNote[]>(
      `/api/wa/company/collab/notes/${encodeURIComponent(chatId)}`
    )
      .then((rows) => {
        if (alive) setNotes(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [chatId]);

  useSocketEvent<InternalNote>("NOTE_ADDED", (n) => {
    if (!n || n.chatId !== chatId) return;
    setNotes((cur) => (cur.some((x) => x.id === n.id) ? cur : [n, ...cur]));
  });
  useSocketEvent<{ chatId: string; noteId: number }>("NOTE_DELETED", (p) => {
    if (!p || p.chatId !== chatId) return;
    setNotes((cur) => cur.filter((n) => n.id !== p.noteId));
  });

  async function submit() {
    if (!chatId || !draft.trim() || busy) return;
    setBusy(true);
    try {
      const body = draft.trim();
      // Keep only mentions whose @name still survives in the final text; the
      // backend re-validates every id and rebuilds the display name anyway.
      const mentions = reconcileMentions(body, tracked);
      const created = await postJSON<InternalNote>(
        `/api/wa/company/collab/notes/${encodeURIComponent(chatId)}`,
        mentions.length ? { body, mentions } : { body }
      );
      // Optimistic insert — the NOTE_ADDED socket echo dedup is already
      // guarded by id check.
      setNotes((cur) =>
        cur.some((x) => x.id === created.id) ? cur : [created, ...cur]
      );
      setDraft("");
      setTracked([]);
      setMentionTok(null);
    } catch {
      // swallow; the user can retry
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: number) {
    if (!chatId) return;
    try {
      await fetch(
        `/api/wa/company/collab/notes/${encodeURIComponent(chatId)}/${id}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "X-CSRF-Token":
              (typeof document !== "undefined" &&
                document.cookie
                  .split("; ")
                  .find((c) => c.startsWith("portal_csrf="))
                  ?.slice(12)) ||
              "",
          },
        }
      );
      setNotes((cur) => cur.filter((n) => n.id !== id));
    } catch {}
  }

  return (
    <section className="px-4 py-4 border-b border-wa-divider">
      <div className="flex items-center gap-2 mb-2">
        <StickyNote size={14} className="text-text-accent" />
        <div className="text-[13px] font-semibold text-wa-text">
          Internal notes
        </div>
        {mentionUnread > 0 && chatId && (
          <button
            type="button"
            onClick={() => clearMentionUnread(chatId)}
            title="Dismiss mention alert"
            className="ml-2 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-wa-hover text-wa-link"
          >
            @ you · {mentionUnread}
          </button>
        )}
        <span className="text-[11px] text-wa-text-muted ml-auto">
          {notes.length} {notes.length === 1 ? "note" : "notes"}
        </span>
      </div>
      {canWrite && (
        <div className="flex gap-2 mb-3">
          <div className="relative flex-1">
            <textarea
              ref={taRef}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value.slice(0, 4000));
                syncMention(e.target);
              }}
              onKeyDown={onNoteKeyDown}
              onClick={(e) => syncMention(e.currentTarget)}
              onFocus={() => {
                // Engaging with the notes counts as seeing the mention.
                if (chatId) clearMentionUnread(chatId);
              }}
              onKeyUp={(e) => {
                // Caret moved without an edit (arrow/home/end) — re-evaluate the
                // active @token, but don't fight the open-dropdown navigation.
                if (
                  mentionOpen &&
                  ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)
                )
                  return;
                syncMention(e.currentTarget);
              }}
              onBlur={() => setMentionTok(null)}
              rows={2}
              placeholder="Leave a note… type @ to mention a teammate"
              role="textbox"
              aria-autocomplete="list"
              aria-expanded={mentionOpen}
              aria-controls={mentionOpen ? NOTE_MENTION_LISTBOX : undefined}
              aria-activedescendant={
                mentionOpen && mentionCandidates[mentionIndex]
                  ? `${NOTE_MENTION_LISTBOX}-opt-${mentionCandidates[mentionIndex].key}`
                  : undefined
              }
              className="w-full text-[13px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 resize-y outline-none focus:border-text-accent"
            />
            <MentionDropdown
              listboxId={NOTE_MENTION_LISTBOX}
              candidates={mentionCandidates}
              activeIndex={mentionIndex}
              onSelect={selectMention}
              onHover={setMentionIndex}
            />
          </div>
          <button
            type="button"
            disabled={busy || !draft.trim()}
            onClick={submit}
            className="self-start text-xs px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            Save
          </button>
        </div>
      )}
      {notes.length === 0 ? (
        <div className="text-[12px] text-wa-text-muted py-2">
          No notes yet. Notes are visible to the support team only — never
          sent to WhatsApp.
        </div>
      ) : (
        <ul className="space-y-2">
          {notes.map((n) => {
            const mine = user?.id === n.userId;
            const canDelete = mine || user?.role === "admin";
            return (
              <li
                key={n.id}
                className="rounded-md bg-bg-base border border-border-subtle px-3 py-2"
              >
                <div className="flex items-baseline justify-between gap-2 mb-1">
                  <span className="text-[12px] font-semibold text-text-primary">
                    {n.userName || `User ${n.userId}`}
                  </span>
                  <span className="text-[11px] text-wa-text-muted shrink-0">
                    {fmtRelativeShort(n.createdAt)}
                  </span>
                </div>
                <div className="text-[13px] text-text-primary whitespace-pre-wrap break-words">
                  <MentionRenderer body={n.body} mentions={n.mentions} />
                </div>
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => remove(n.id)}
                    title="Delete note"
                    className="mt-1 text-[11px] text-wa-text-muted hover:text-status-error inline-flex items-center gap-1"
                  >
                    <Trash2 size={11} /> delete
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---------- Activity feed (chat-scoped) ----------
// Chronological collab activity for the chat (lock acquired/released, notes
// added/deleted, message sent, lock overrides). Backed by
// /api/wa/company/collab/activity/:chatId. Live appended via the existing
// LOCK_ACQUIRED / LOCK_RELEASED / NOTE_ADDED socket events; message sends
// fall out of the same activity_log on next refresh (every 30s).

function CollabActivity({ chatId }: { chatId: string | null }) {
  const [rows, setRows] = useState<ActivityRow[]>([]);
  const [expanded, setExpanded] = useState(false);

  const reload = useCallback(() => {
    if (!chatId) return;
    getJSON<ActivityRow[]>(
      `/api/wa/company/collab/activity/${encodeURIComponent(chatId)}?limit=30`
    )
      .then(setRows)
      .catch(() => {});
  }, [chatId]);

  useEffect(() => {
    setRows([]);
    reload();
  }, [reload]);

  // Refresh every 30s while panel open. Cheap (30 row query, indexed).
  useEffect(() => {
    if (!chatId) return;
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, [chatId, reload]);

  // Trigger a refresh on any collab socket event for this chat — gives an
  // instant update without waiting for the 30s tick.
  useSocketEvent<any>("LOCK_ACQUIRED", (p) => {
    if (p?.chatId === chatId) reload();
  });
  useSocketEvent<any>("LOCK_RELEASED", (p) => {
    if (p?.chatId === chatId) reload();
  });
  useSocketEvent<any>("NOTE_ADDED", (p) => {
    if (p?.chatId === chatId) reload();
  });
  useSocketEvent<any>("NOTE_DELETED", (p) => {
    if (p?.chatId === chatId) reload();
  });

  const shown = expanded ? rows : rows.slice(0, 8);

  return (
    <section className="px-4 py-4 border-b border-wa-divider">
      <div className="flex items-center gap-2 mb-2">
        <ActivityIcon size={14} className="text-text-accent" />
        <div className="text-[13px] font-semibold text-wa-text">Activity</div>
        <span className="text-[11px] text-wa-text-muted ml-auto">
          {rows.length} {rows.length === 1 ? "event" : "events"}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="text-[12px] text-wa-text-muted py-2">
          No agent activity recorded yet.
        </div>
      ) : (
        <ul className="space-y-2">
          {shown.map((r) => (
            <li
              key={r.id}
              className="flex items-start gap-2 text-[12.5px] text-text-primary"
            >
              <ActivityKindIcon kind={r.kind} />
              <div className="flex-1 min-w-0">
                <div>
                  <span className="font-semibold">
                    {r.userName || `User ${r.userId}`}
                  </span>{" "}
                  <span className="text-wa-text-muted">
                    {humanizeActivityKind(r.kind)}
                  </span>
                </div>
                <div className="text-[11px] text-wa-text-muted">
                  {fmtRelativeShort(r.createdAt)}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {rows.length > 8 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-2 text-[12px] text-text-accent hover:underline font-medium"
        >
          {expanded ? "Show less" : `Show all ${rows.length}`}
        </button>
      )}
    </section>
  );
}

function ActivityKindIcon({ kind }: { kind: string }) {
  const cls = "shrink-0 mt-0.5 text-text-accent";
  if (kind === "lock_acquired") return <Lock size={12} className={cls} />;
  if (kind === "lock_released") return <Unlock size={12} className={cls} />;
  if (kind === "lock_override_send")
    return <Lock size={12} className={cls + " text-status-warning"} />;
  if (kind === "note_added" || kind === "note_deleted")
    return <StickyNote size={12} className={cls} />;
  if (kind === "agent_viewing" || kind === "presence_active_chat")
    return <Eye size={12} className={cls} />;
  return <MessageSquare size={12} className={cls} />;
}

function humanizeActivityKind(kind: string): string {
  switch (kind) {
    case "lock_acquired":
      return "started handling this chat";
    case "lock_released":
      return "released the chat";
    case "lock_override_send":
      return "replied while another agent held the chat";
    case "note_added":
      return "added an internal note";
    case "note_deleted":
      return "deleted an internal note";
    case "message.text.sent":
      return "sent a text reply";
    case "message.media.sent":
      return "sent a media reply";
    case "agent_viewing":
      return "viewed the chat";
    default:
      return kind.replace(/[._]/g, " ");
  }
}

// ---------- Support workflow (Phase 2A) ----------
// Status (open / in_progress / resolved / closed), claim/release, tag
// apply. Mutations call /api/wa/company/support/* which fan out
// chat:update so every connected client repaints in place.

type Chat2A = {
  id: string;
  status?: string;
  claimedByUserId?: number | null;
  claimedByName?: string | null;
  tags?: Array<{ id: number; name: string; color: string }>;
};

type SupportTagOption = { id: number; name: string; color: string };

const SUPPORT_TAG_COLOR_MAP: Record<string, string> = {
  gray: "bg-bg-elevated text-text-tertiary border-border-subtle",
  red: "bg-status-error/15 text-status-error border-status-error/40",
  orange: "bg-status-warning/15 text-status-warning border-status-warning/40",
  yellow: "bg-yellow-500/15 text-yellow-500 border-yellow-500/40",
  green: "bg-status-online/15 text-status-online border-status-online/40",
  blue: "bg-text-accent/15 text-text-accent border-text-accent/40",
  purple: "bg-purple-500/15 text-purple-500 border-purple-500/40",
  pink: "bg-pink-500/15 text-pink-500 border-pink-500/40",
};

/**
 * WhatsApp-style "Media, Links and Docs" with three tabs.
 *
 * Replaces a single flat grid that rendered a generic page glyph for every
 * non-image row — so 15 documents looked like 15 identical grey squares with
 * no way to tell them apart or find the one you wanted.
 *
 * Each tab gets the layout that actually suits its content: Media stays a
 * square thumbnail grid (the image IS the label), while Docs and Links become
 * LISTS, because their identity is a filename or a URL — text that a square
 * tile cannot show.
 */
/** WhatsApp groups its media grid by period; mirror those bucket labels. */
function periodLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth()
  ) {
    return "THIS MONTH";
  }
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(undefined, { month: "long" }).toUpperCase();
  }
  return d
    .toLocaleDateString(undefined, { month: "long", year: "numeric" })
    .toUpperCase();
}

/** Group an already-sorted (newest-first) list into period buckets, in order. */
function groupByPeriod<T extends { ts: number }>(items: T[]) {
  const out: Array<{ label: string; items: T[] }> = [];
  for (const it of items) {
    const label = periodLabel(it.ts);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(it);
    else out.push({ label, items: [it] });
  }
  return out;
}

function MediaLinksDocs({
  info,
  error,
}: {
  info: ContactInfo | null;
  error?: string | null;
}) {
  const [tab, setTab] = useState<"media" | "docs" | "links">("media");
  const companySessionId = useCompanySession().state.sessionId || "";

  // Each list arrives pre-scoped from the backend with its OWN limit — the
  // filters that used to live here were slicing one shared LIMIT 12, so a
  // document-heavy chat rendered an empty Media tab. Kept as a defensive
  // filter on recentMedia only, so an older backend that still returns mixed
  // rows degrades to correct-but-truncated instead of leaking docs into the
  // photo grid.
  const media = (info?.recentMedia || []).filter(
    (m) => m.type === "image" || m.type === "video" || m.type === "sticker"
  );
  // The grid opens the same in-app viewer as the chat (← / → through these
  // items, Esc closes) instead of sending the file to a new browser tab.
  const viewerItems: ViewerItem[] = media.map((m) => ({
    id: m.id,
    chatId: info?.chatId || "",
    type: m.type as ViewerItem["type"],
    mediaUrl: m.mediaUrl,
    mimetype: m.mimetype,
    filename: m.filename,
  }));
  const docs = info?.recentDocs || [];
  const links = info?.recentLinks || [];

  const TABS = [
    // Show the chat's TRUE totals, not the length of the truncated preview
    // list — "Media 30" on a chat with 400 photos would be a lie.
    { key: "media" as const, label: "Media", count: info?.mediaCount ?? media.length },
    { key: "docs" as const, label: "Docs", count: info?.docCount ?? docs.length },
    { key: "links" as const, label: "Links", count: links.length },
  ];

  // The attachment URL (?download=1): the real filename, and the Android
  // app's WebView downloads it instead of opening it inline.
  const fileHref = (m: { id: string }) =>
    `/api/wa/company/media/${encodeURIComponent(info?.chatId || "")}/${encodeURIComponent(m.id)}?download=1`;

  return (
    <section className="border-b border-wa-divider">
      <div className="px-4 pt-4 pb-2 text-[13px] font-semibold text-wa-text">
        Media, Links and Docs
      </div>
      {/* Underline tabs, WhatsApp Web's own pattern: the active tab is marked
          by a rule directly above the content it governs. */}
      <div
        role="tablist"
        aria-label="Shared content"
        className="flex border-b border-wa-divider"
      >
        {TABS.map((t) => (
          <button
            key={t.key}
            role="tab"
            type="button"
            aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            className={clsx(
              "flex-1 py-2.5 text-[13px] font-medium border-b-2 -mb-px transition-colors",
              tab === t.key
                ? "border-status-online text-status-online"
                : "border-transparent text-wa-text-muted hover:text-wa-text"
            )}
          >
            {t.label}
            {t.count > 0 && (
              <span className="ml-1.5 text-[11px] opacity-70">{t.count}</span>
            )}
          </button>
        ))}
      </div>

      <div className="px-4 py-3">
        {tab === "media" &&
          (media.length === 0 ? (
            <EmptyTab
              label={
                error
                  ? "Couldn't load shared media"
                  : "No photos or videos yet"
              }
            />
          ) : (
            // Bucketed by period ("THIS MONTH", "JULY", "MARCH 2025") the way
            // WhatsApp does — an undated wall of thumbnails gives no sense of
            // when anything was shared.
            <MediaViewerProvider sessionId={companySessionId} messages={viewerItems}>
              <div className="space-y-3">
                {groupByPeriod(media).map((bucket) => (
                  <div key={bucket.label}>
                    <div className="text-[11px] font-medium tracking-wide text-wa-text-muted mb-1.5">
                      {bucket.label}
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {bucket.items.map((m) => (
                        <MediaGridTile
                          key={m.id}
                          item={viewerItems.find((v) => v.id === m.id)!}
                        >
                          {m.mediaUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={mediaUrl(m.mediaUrl)}
                              alt=""
                              loading="lazy"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            // Not cached on disk yet — a placeholder beats a
                            // broken <img>; the viewer still fetches the file.
                            <ImageIcon size={20} />
                          )}
                        </MediaGridTile>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </MediaViewerProvider>
          ))}

        {tab === "docs" &&
          (docs.length === 0 ? (
            <EmptyTab
              label={error ? "Couldn't load documents" : "No documents yet"}
            />
          ) : (
            <ul className="space-y-1">
              {docs.map((m) => (
                <li key={m.id}>
                  <a
                    href={fileHref(m)}
                    download={m.filename || ""}
                    className="flex items-center gap-2.5 p-2 rounded hover:bg-wa-hover transition-colors"
                  >
                    <FileText size={18} className="shrink-0 text-wa-text-muted" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] text-wa-text truncate">
                        {m.filename || "Document"}
                      </span>
                      <span className="block text-[11px] text-wa-text-muted">
                        {new Date(m.ts).toLocaleDateString()}
                      </span>
                    </span>
                    <Download size={15} className="shrink-0 text-wa-text-muted" />
                  </a>
                </li>
              ))}
            </ul>
          ))}

        {tab === "links" &&
          (links.length === 0 ? (
            <EmptyTab label={error ? "Couldn't load links" : "No links yet"} />
          ) : (
            <ul className="space-y-1">
              {links.map((l, i) => (
                <li key={`${l.id}-${i}`}>
                  <a
                    href={l.url.startsWith("http") ? l.url : `https://${l.url}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block p-2 rounded hover:bg-wa-hover transition-colors"
                  >
                    <span className="block text-[13px] text-status-online truncate">
                      {l.url}
                    </span>
                    <span className="block text-[11px] text-wa-text-muted">
                      {new Date(l.ts).toLocaleDateString()}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          ))}
      </div>
    </section>
  );
}

/** One Media-tab tile: opens the shared in-app viewer, not a new tab. */
function MediaGridTile({ item, children }: { item: ViewerItem; children: React.ReactNode }) {
  const viewer = useMediaViewer();
  return (
    <button
      type="button"
      onClick={() => viewer?.open(item)}
      aria-label={item.type === "video" ? "Open video" : "Open photo"}
      className="aspect-square bg-wa-header rounded-md overflow-hidden flex items-center justify-center text-wa-text-muted hover:opacity-90 transition-opacity"
    >
      {children}
    </button>
  );
}

function EmptyTab({ label }: { label: string }) {
  return <div className="text-[12px] text-wa-text-muted py-3 text-center">{label}</div>;
}

function SupportWorkflow({ chatId }: { chatId: string | null }) {
  const { user } = useAuth();
  const [chat, setChat] = useState<Chat2A | null>(null);
  const [tagOptions, setTagOptions] = useState<SupportTagOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canAct = user?.role === "admin" || user?.role === "operator";

  const reload = useCallback(() => {
    if (!chatId) return;
    // The full chat row carries status/claim/tags via getChatById's join.
    // Reuse /api/wa/company/chats (cheap) and find ours rather than
    // calling getChatById per chat (no public route for that today).
    getJSON<Chat2A[]>("/api/wa/company/chats")
      .then((rows) => {
        setChat(rows.find((c) => c.id === chatId) || null);
      })
      .catch(() => setChat(null));
  }, [chatId]);

  useEffect(() => {
    setChat(null);
    reload();
    getJSON<SupportTagOption[]>("/api/wa/company/support/tags")
      .then(setTagOptions)
      .catch(() => setTagOptions([]));
  }, [reload, chatId]);

  // Live update when chat:update fires for this chat.
  useSocketEvent<Chat2A>("chat:update", (c) => {
    if (c && c.id === chatId) setChat((cur) => ({ ...(cur || {}), ...c }));
  });

  async function setStatus(status: string) {
    if (!chatId) return;
    setBusy(true);
    setErr(null);
    try {
      await fetch(
        `/api/wa/company/support/chats/${encodeURIComponent(chatId)}/status`,
        {
          method: "PATCH",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token":
              (typeof document !== "undefined" &&
                document.cookie
                  .split("; ")
                  .find((c) => c.startsWith("portal_csrf="))
                  ?.slice(12)) ||
              "",
          },
          body: JSON.stringify({ status }),
        }
      );
      reload();
    } catch (e: any) {
      setErr(e?.message || "failed");
    } finally {
      setBusy(false);
    }
  }

  async function toggleClaim() {
    if (!chatId) return;
    setBusy(true);
    setErr(null);
    try {
      const mine = chat?.claimedByUserId === user?.id;
      const csrf =
        (typeof document !== "undefined" &&
          document.cookie
            .split("; ")
            .find((c) => c.startsWith("portal_csrf="))
            ?.slice(12)) ||
        "";
      if (mine) {
        await fetch(
          `/api/wa/company/support/chats/${encodeURIComponent(chatId)}/claim`,
          { method: "DELETE", credentials: "include", headers: { "X-CSRF-Token": csrf } }
        );
      } else {
        await fetch(
          `/api/wa/company/support/chats/${encodeURIComponent(chatId)}/claim`,
          { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf, "Content-Type": "application/json" }, body: "{}" }
        );
      }
      reload();
    } catch (e: any) {
      setErr(e?.message || "failed");
    } finally {
      setBusy(false);
    }
  }

  async function toggleTag(tagId: number, applied: boolean) {
    if (!chatId) return;
    setBusy(true);
    try {
      const csrf =
        (typeof document !== "undefined" &&
          document.cookie
            .split("; ")
            .find((c) => c.startsWith("portal_csrf="))
            ?.slice(12)) ||
        "";
      await fetch(
        `/api/wa/company/support/chats/${encodeURIComponent(chatId)}/tags/${tagId}`,
        {
          method: applied ? "DELETE" : "POST",
          credentials: "include",
          headers: { "X-CSRF-Token": csrf, "Content-Type": "application/json" },
          body: "{}",
        }
      );
      reload();
    } finally {
      setBusy(false);
    }
  }

  if (!canAct) return null;

  const status = (chat?.status || "open") as
    | "open"
    | "in_progress"
    | "resolved"
    | "closed";
  const claimed = !!chat?.claimedByUserId;
  const mine = chat?.claimedByUserId === user?.id;
  const appliedTagIds = new Set((chat?.tags || []).map((t) => t.id));

  return (
    <section className="px-4 py-3 border-b border-wa-divider">
      <div className="flex items-center gap-2 mb-2">
        <ActivityIcon size={14} className="text-text-accent" />
        <div className="text-[13px] font-semibold text-wa-text">
          Support workflow
        </div>
      </div>
      {/* Claim row */}
      <div className="mb-2">
        <div className="text-[11.5px] text-wa-text-muted mb-1">
          {claimed
            ? mine
              ? "You own this chat"
              : `Owned by ${chat?.claimedByName || `User ${chat?.claimedByUserId}`}`
            : "Unassigned"}
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={toggleClaim}
          className="text-xs px-2.5 py-1 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
        >
          {mine ? "Release" : claimed ? "Take over" : "Claim"}
        </button>
      </div>
      {/* Status row */}
      <div className="mb-2">
        <div className="text-[11.5px] text-wa-text-muted mb-1">Status</div>
        <div className="flex gap-1.5 flex-wrap">
          {(
            ["open", "in_progress", "resolved", "closed"] as const
          ).map((s) => (
            <button
              key={s}
              type="button"
              disabled={busy}
              onClick={() => setStatus(s)}
              className={clsxLite(
                "text-xs px-2.5 py-1 rounded-md border font-medium",
                status === s
                  ? "bg-text-accent text-bg-base border-text-accent"
                  : "border-border-subtle text-text-primary hover:bg-bg-elevated",
                busy && "opacity-50"
              )}
            >
              {s.replace("_", " ")}
            </button>
          ))}
        </div>
      </div>
      {/* Tag row */}
      {tagOptions.length > 0 && (
        <div>
          <div className="text-[11.5px] text-wa-text-muted mb-1">Tags</div>
          <div className="flex gap-1.5 flex-wrap">
            {tagOptions.map((t) => {
              const applied = appliedTagIds.has(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleTag(t.id, applied)}
                  className={clsxLite(
                    "text-xs px-2 py-0.5 rounded-full border font-medium",
                    applied
                      ? SUPPORT_TAG_COLOR_MAP[t.color] || SUPPORT_TAG_COLOR_MAP.gray
                      : "border-border-subtle text-text-tertiary hover:text-text-primary",
                    busy && "opacity-50"
                  )}
                >
                  {applied ? "✓ " : ""}
                  {t.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {err && <div className="text-xs text-status-error mt-1">{err}</div>}
    </section>
  );
}

// ---------- Customer profile (Phase 2B) ----------
// Per-(session,jid) CRM record. Backed by /api/wa/company/profiles/:jid.
// Distinct from `contacts` (WhatsApp-supplied) — this is editable agent
// notes about the customer (company, email, free-form custom fields).

type CustomerProfile = {
  jid?: string;
  displayName?: string | null;
  company?: string | null;
  email?: string | null;
  customFields?: Record<string, string>;
  firstSeenAt?: number | null;
  updatedAt?: number | null;
};

function CustomerProfileSection({ chatId }: { chatId: string | null }) {
  const { user } = useAuth();
  const [profile, setProfile] = useState<CustomerProfile | null>(null);
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<CustomerProfile>({});
  const [busy, setBusy] = useState(false);
  const canWrite = user?.role === "admin" || user?.role === "operator";

  useEffect(() => {
    if (!chatId) return;
    setEdit(false);
    setProfile(null);
    getJSON<CustomerProfile>(
      `/api/wa/company/profiles/${encodeURIComponent(chatId)}`
    )
      .then((p) => {
        setProfile(p || {});
        setDraft(p || {});
      })
      .catch(() => {
        setProfile({});
        setDraft({});
      });
  }, [chatId]);

  async function save() {
    if (!chatId) return;
    setBusy(true);
    try {
      const r = await putJSON<CustomerProfile>(
        `/api/wa/company/profiles/${encodeURIComponent(chatId)}`,
        {
          displayName: draft.displayName || null,
          company: draft.company || null,
          email: draft.email || null,
          customFields: draft.customFields || {},
        }
      );
      setProfile(r);
      setDraft(r);
      setEdit(false);
    } finally {
      setBusy(false);
    }
  }

  const customFields = profile?.customFields || {};
  const hasAny =
    !!profile?.displayName ||
    !!profile?.company ||
    !!profile?.email ||
    Object.keys(customFields).length > 0;

  return (
    <section className="px-4 py-4 border-b border-wa-divider">
      <div className="flex items-center gap-2 mb-2">
        <Users size={14} className="text-text-accent" />
        <div className="text-[13px] font-semibold text-wa-text">
          Customer profile
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => setEdit((v) => !v)}
            className="ml-auto text-[11.5px] text-text-accent hover:underline font-medium"
          >
            {edit ? "Cancel" : hasAny ? "Edit" : "Add"}
          </button>
        )}
      </div>
      {edit ? (
        <div className="space-y-2">
          <input
            value={draft.displayName || ""}
            onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
            placeholder="Display name (e.g. Rahul / ACME Co)"
            className="w-full text-[13px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-2 py-1.5 outline-none focus:border-text-accent"
          />
          <input
            value={draft.company || ""}
            onChange={(e) => setDraft({ ...draft, company: e.target.value })}
            placeholder="Company"
            className="w-full text-[13px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-2 py-1.5 outline-none focus:border-text-accent"
          />
          <input
            value={draft.email || ""}
            onChange={(e) => setDraft({ ...draft, email: e.target.value })}
            placeholder="Email"
            className="w-full text-[13px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-2 py-1.5 outline-none focus:border-text-accent"
          />
          <button
            type="button"
            disabled={busy}
            onClick={save}
            className="text-xs px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      ) : hasAny ? (
        <dl className="text-[12.5px] grid grid-cols-[80px_1fr] gap-y-1 text-text-primary">
          {profile?.displayName && (
            <>
              <dt className="text-text-tertiary">Name</dt>
              <dd className="truncate">{profile.displayName}</dd>
            </>
          )}
          {profile?.company && (
            <>
              <dt className="text-text-tertiary">Company</dt>
              <dd className="truncate">{profile.company}</dd>
            </>
          )}
          {profile?.email && (
            <>
              <dt className="text-text-tertiary">Email</dt>
              <dd className="truncate">{profile.email}</dd>
            </>
          )}
          {profile?.firstSeenAt && (
            <>
              <dt className="text-text-tertiary">First seen</dt>
              <dd className="truncate">
                {new Date(profile.firstSeenAt).toLocaleDateString()}
              </dd>
            </>
          )}
        </dl>
      ) : (
        <div className="text-[12px] text-wa-text-muted">
          No profile yet. Click {canWrite ? "Add" : "—"} to record details
          that survive WhatsApp resets.
        </div>
      )}
    </section>
  );
}

// ---------- Per-chat mute ----------
// Server-side suppression of mobile push for this chat for THIS user. The
// in-app sound still fires unless the global notification_settings flip
// it off — chat-level mute is meant as a "stop waking me on the lock
// screen for this customer" knob, not a full silence.

function PerChatMute({ chatId }: { chatId: string | null }) {
  const [prefs, setPrefs] = useState<{
    mutedUntil: number | null;
    pinnedAt: number | null;
    archivedAt: number | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    if (!chatId) return;
    getJSON<{
      mutedUntil: number | null;
      pinnedAt: number | null;
      archivedAt: number | null;
    }>(`/api/wa/company/chats/${encodeURIComponent(chatId)}/prefs`)
      .then((p) => setPrefs(p))
      .catch(() => setPrefs(null));
  }, [chatId]);

  useEffect(() => {
    setPrefs(null);
    reload();
  }, [reload]);

  const muted =
    !!prefs?.mutedUntil && Date.now() < (prefs.mutedUntil || 0);
  const pinned = !!prefs?.pinnedAt;
  const archived = !!prefs?.archivedAt;

  async function patchPrefs(patch: Record<string, number | null>) {
    if (!chatId) return;
    setBusy(true);
    try {
      const next = await putJSON<{
        mutedUntil: number | null;
        pinnedAt: number | null;
        archivedAt: number | null;
      }>(`/api/wa/company/chats/${encodeURIComponent(chatId)}/prefs`, patch);
      setPrefs(next);
    } finally {
      setBusy(false);
    }
  }
  function setMute(ms: number | null) {
    return patchPrefs({ mutedUntil: ms == null ? null : Date.now() + ms });
  }

  return (
    <section className="px-4 py-3 border-b border-wa-divider">
      <div className="flex items-center gap-2 mb-1.5">
        <Eye size={14} className="text-text-accent" />
        <div className="text-[13px] font-semibold text-wa-text">
          This chat (just for me)
        </div>
      </div>
      <div className="flex gap-1.5 mb-2">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            patchPrefs({ pinnedAt: pinned ? null : Date.now() })
          }
          className={clsxLite(
            "text-xs px-2.5 py-1 rounded-md border font-medium",
            pinned
              ? "bg-text-accent text-bg-base border-text-accent"
              : "border-border-subtle text-text-primary hover:bg-bg-elevated",
            busy && "opacity-50"
          )}
        >
          {pinned ? "Unpin" : "Pin"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            patchPrefs({ archivedAt: archived ? null : Date.now() })
          }
          className={clsxLite(
            "text-xs px-2.5 py-1 rounded-md border font-medium",
            archived
              ? "bg-text-tertiary text-bg-base border-text-tertiary"
              : "border-border-subtle text-text-primary hover:bg-bg-elevated",
            busy && "opacity-50"
          )}
        >
          {archived ? "Unarchive" : "Archive"}
        </button>
        {chatId && <ExportChatButton chatId={chatId} />}
      </div>
      <div className="text-[11.5px] text-wa-text-muted mb-2">
        {muted
          ? `Muted until ${new Date(prefs!.mutedUntil!).toLocaleString()}. Lock-screen push from this chat is silent. In-app sound still respects your global preferences.`
          : "When muted, no push notifications fire for this chat on any of your devices. In-app sound (when the tab is open) is unaffected."}
      </div>
      {muted ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => setMute(null)}
          className="text-xs px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
        >
          Unmute
        </button>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {[
            { label: "1 hour", ms: 60 * 60_000 },
            { label: "8 hours", ms: 8 * 60 * 60_000 },
            { label: "1 week", ms: 7 * 24 * 60 * 60_000 },
            { label: "Always", ms: 100 * 365 * 24 * 60 * 60_000 },
          ].map((opt) => (
            <button
              key={opt.label}
              type="button"
              disabled={busy}
              onClick={() => setMute(opt.ms)}
              className="text-xs px-2.5 py-1 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
            >
              Mute {opt.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function clsxLite(...args: Array<string | false | null | undefined>) {
  return args.filter(Boolean).join(" ");
}

// Phase 3H — POST /api/wa/company/export/chat/:chatId returns a CSV
// transcript. We POST via a hidden form so the browser handles the file
// download natively (no JS blob shuffle needed). CSRF token is on the
// form too because the export endpoint is CSRF-protected like other writes.
function ExportChatButton({ chatId }: { chatId: string }) {
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form
      ref={formRef}
      method="POST"
      action={`/api/wa/company/export/chat/${encodeURIComponent(chatId)}`}
      target="_blank"
      className="inline"
    >
      <input
        type="hidden"
        name="_csrf"
        value={
          (typeof document !== "undefined" &&
            document.cookie
              .split("; ")
              .find((c) => c.startsWith("portal_csrf="))
              ?.slice(12)) ||
          ""
        }
      />
      {/* Header-name fallback for backends that only read CSRF from the
          X-CSRF-Token header — the form submission cannot set a custom
          header, so we use fetch+blob below as the actual download path. */}
      <button
        type="button"
        onClick={async () => {
          try {
            // Android app: it can't save a file the page builds, so the
            // server answers with a short-lived download link instead.
            if (isNativeApp()) {
              const { url } = await postForDownloadLink(
                `/api/wa/company/export/chat/${encodeURIComponent(chatId)}`,
                {}
              );
              openDownload(url);
              return;
            }
            const csrf =
              (typeof document !== "undefined" &&
                document.cookie
                  .split("; ")
                  .find((c) => c.startsWith("portal_csrf="))
                  ?.slice(12)) ||
              "";
            const r = await fetch(
              `/api/wa/company/export/chat/${encodeURIComponent(chatId)}`,
              {
                method: "POST",
                credentials: "include",
                headers: { "X-CSRF-Token": csrf },
              }
            );
            if (!r.ok) throw new Error(`export failed (${r.status})`);
            const blob = await r.blob();
            saveBlob(blob, `chat-${chatId.replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now()}.csv`);
          } catch (e: any) {
            alert(e?.message || "export failed");
          }
        }}
        className="text-xs px-2.5 py-1 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated"
        title="Download chat as CSV"
      >
        Export CSV
      </button>
    </form>
  );
}

function fmtRelativeShort(ts: number): string {
  const ms = Date.now() - ts;
  if (ms < 60_000) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}

/**
 * Filter participants by free-text query against display name + phone +
 * raw JID local-part. Case-insensitive, accepts partial digits.
 */
/**
 * One place that decides what a group member is CALLED, so the row, the avatar
 * and the search box can never disagree.
 *
 * Priority (the backend has already applied saved-name -> push-name -> notify
 * when producing `displayName`):
 *   0. the company number   -> "You", number on line 2 (as WhatsApp shows it)
 *   1. resolved name        -> name on line 1, formatted number on line 2
 *   2. no name, has number  -> formatted number on line 1, no second line
 *   3. neither              -> a neutral label + the last 4 of the participant id
 *
 * Since group metadata is read with Baileys 7's `phoneNumber` field, case 3 is
 * left only for groups where WhatsApp itself hides members' numbers.
 *
 * Case 3 exists because of WhatsApp privacy LIDs. A `<digits>@lid` participant
 * is an ALIAS, not a phone number: `pn`, `name` and `notify` all come back null
 * and there is no number to show. Rendering those digits as `+<lid>` would
 * invent a real-looking phone number that belongs to someone else entirely
 * (it previously produced things like "+269 3803 8238 8364"), so we never do
 * it. The word "Unknown" is never rendered either.
 */
export function resolveMemberIdentity(p: GroupParticipant): {
  primary: string;
  secondary: string | null;
  initials: string;
  hasIdentity: boolean;
} {
  const name = p.displayName?.trim() || null;
  const pretty = p.phoneNumber ? formatPhoneNumber(p.phoneNumber) : "";
  const localPart = (p.jid || "").split("@")[0];

  if (p.isSelf) {
    return {
      primary: "You",
      secondary: pretty || null,
      initials: chatInitials(name || "You"),
      hasIdentity: true,
    };
  }
  if (name) {
    return {
      primary: name,
      secondary: pretty || null,
      initials: chatInitials(name),
      hasIdentity: true,
    };
  }
  if (pretty) {
    return {
      primary: pretty,
      // Number is already the headline — no redundant second line.
      secondary: null,
      // Last two digits, so nameless rows stay distinguishable at a glance.
      initials: localPart.slice(-2) || "#",
      hasIdentity: true,
    };
  }
  return {
    primary: `WhatsApp user ${localPart.slice(-4)}`,
    secondary: null,
    initials: localPart.slice(-2) || "#",
    hasIdentity: false,
  };
}

/** Strip everything that is not a letter or digit — so "+91 63066-12532",
 *  "916306612532" and "91 63066 12532" all match one another. */
function normalizeSearch(v: string): string {
  return (v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function filterParticipants(list: GroupParticipant[], query: string) {
  const raw = (query || "").trim().toLowerCase();
  if (!raw) return list;
  const q = normalizeSearch(raw);
  if (!q) return list;
  return list.filter((p) => {
    const { primary } = resolveMemberIdentity(p);
    if (normalizeSearch(primary).includes(q)) return true;
    if (p.displayName && normalizeSearch(p.displayName).includes(q)) return true;
    // Match the raw number regardless of how the user typed the separators.
    if (p.phoneNumber && normalizeSearch(p.phoneNumber).includes(q)) return true;
    if (p.jid && normalizeSearch(p.jid.split("@")[0]).includes(q)) return true;
    return false;
  });
}
