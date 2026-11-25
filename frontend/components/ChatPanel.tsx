"use client";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  Ticket,
  TicketPlus,
  Paperclip,
  Send,
  FileText,
  Users,
  User,
  Check,
  CheckCheck,
  Clock,
  Image as ImageIcon,
  Download,
  Smile,
  Search,
  Film,
  Music,
  Play,
  Mic,
  Forward,
  CornerUpRight,
  Trash2,
  Ban,
  SmilePlus,
  MapPin,
  RefreshCw,
  AlertCircle,
  ChevronDown,
  Reply,
  Pencil,
  Info,
  X,
  Plus,
  Sparkles,
  Loader2,
  SpellCheck,
  Briefcase,
  Pin,
  PinOff,
  Star,
  StarOff,
} from "lucide-react";
import type { Chat, Message } from "@/lib/types";
import { useSelfDigits } from "@/lib/company-session";
import { linkify } from "@/lib/linkify";
import { isNativeApp } from "@/lib/native/capacitor";
import { toast } from "sonner";
import { getJSON, postJSON, postForm, postFormWithProgress, mediaUrl, lazyMediaUrl } from "@/lib/api";
import { notify } from "@/lib/notify";
import { aiConfig, improveDraft, type AiStyle, type ImproveMode } from "@/lib/ai";
import { useMessages } from "@/lib/hooks/useMessages";
import { announceTicketsChanged, openTicket, ticketingAccess } from "@/lib/ticketing";
import { AttachTicketDialog } from "@/components/tickets/AttachTicketDialog";
import { apiFailure } from "@/lib/employees";
import { prepareImageForSend } from "@/lib/image-prep";
import { pinMessage, unpinMessage, useMessageMarks } from "@/lib/message-marks";
import PinnedBanner from "./PinnedBanner";
import PinDurationDialog from "./PinDurationDialog";
import {
  formatTypingLabel,
  useTypingIndicator,
} from "@/lib/hooks/useTypingIndicator";
import { useWaTyping, type WaTypingEntry } from "@/lib/hooks/useWaTyping";
import {
  formatDateSeparator,
  formatMessageTime,
  isValidTs,
} from "@/lib/datetime";
import { senderDisplayLabel, senderSingleLine, chatInitials, renderMentionedText, formatPhoneNumber, prettifyMediaMarker, isSelfMention } from "@/lib/sender";
import { useChatLock } from "@/lib/hooks/useChatLock";
import {
  getActiveMentionQuery,
  applyMention,
  reconcileMentions,
  escapeRegExp,
  type MentionUser,
} from "@/lib/mentions";
import { getDraft, saveDraft } from "@/lib/drafts";
import { useGroupParticipants } from "@/lib/hooks/useGroupParticipants";
import type { MentionCandidate } from "@/lib/hooks/useMentionableUsers";
import Avatar from "./Avatar";
import MentionDropdown from "./mentions/MentionDropdown";
import EmojiPicker from "./EmojiPicker";
import MentionInputOverlay from "./mentions/MentionInputOverlay";
import { useAuth } from "./AuthGate";
import ChatHeaderMenu from "./ChatHeaderMenu";
import { MediaViewerProvider, useMediaViewer } from "./MediaViewer";
import MessageInfoDialog from "./MessageInfoDialog";

const SUPPORTED_TYPES = new Set(["text", "image", "document"]);

// Shared typography/box metrics for the composer textarea AND its mention
// highlight overlay. They MUST be byte-identical or the highlighted text drifts
// out of alignment with the caret. `scrollbar-gutter: stable` makes both boxes
// reserve the scrollbar's width: once a long message scrolls, the textarea's
// scrollbar would otherwise narrow only the textarea, the two would wrap at
// different places and the caret would sit away from the visible text.
// `text-rendering` is pinned because the overlay inherits optimizeLegibility
// (kerning) from the page while a textarea does not, which shifts glyphs.
const COMPOSER_TYPO =
  "px-2 py-3 text-base md:text-[15px] leading-5 [scrollbar-gutter:stable] [text-rendering:optimizeLegibility]";
const COMPOSER_MENTION_LISTBOX = "composer-mentions";

// Attach menu splits the picker in two (WhatsApp parity). "Photos & videos"
// pre-filters the dialog to media; "Document" and the paste "add more" input
// use an EMPTY accept, i.e. every file type shows and every file type sends.
const ACCEPT_MEDIA =
  "image/png,image/jpeg,image/webp,image/gif," +
  "video/mp4,video/quicktime,video/webm,video/3gpp,video/x-matroska," +
  ".png,.jpg,.jpeg,.webp,.gif,.mp4,.mov,.webm,.3gp,.mkv";

const ACCEPT_AUDIO =
  "audio/mpeg,audio/mp4,audio/aac,audio/ogg,audio/wav,audio/flac,audio/amr," +
  ".mp3,.m4a,.aac,.ogg,.opus,.wav,.flac,.amr";

// "" = no filter. Deliberate: there is no allow-list on either side any more.
const ACCEPT_DOCS = "";
const ACCEPT_FILES = "";

// Clipboard paste stages any file the clipboard carries — the `kind === "file"`
// guard in onComposerPaste is what keeps a plain-text paste behaving as before.

// Await a delay without a raw Promise executor (see ts-promise-with-resolvers).
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

// Jumping to an older message pages the thread out of Postgres in pages of
// REVEAL_PAGE rows (the server's max), at most REVEAL_MAX_PAGES of them:
// 10,000 rows is about as much as one rendered thread stays smooth with.
const REVEAL_PAGE = 500;
const REVEAL_MAX_PAGES = 20;

// Human-readable size for the pasted-attachment preview chip.
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// Short type label for the pasted-attachment preview (e.g. "Image", "PDF",
// "JSON", "TXT") — derived from the extension for non-images.
function pastedKindLabel(file: File, isImage: boolean): string {
  if (isImage) return "Image";
  const dot = file.name.lastIndexOf(".");
  return dot > 0 ? file.name.slice(dot + 1).toUpperCase() : "Document";
}

function isAllowedFile(f: File) {
  // No allow-list: every file type may be sent. The server mirrors this —
  // classifyMedia in company-routes.js falls back to "document" for anything
  // it doesn't recognise as a photo or video, so nothing 415s. Kept as a
  // function (rather than deleted) so the paste + picker call sites stay put
  // and a future restriction has one place to live.
  return !!f && f.size >= 0;
}


/** A WhatsApp participant @-picked in the composer, as /send/* expects it. */
type CaptionMention = { jid: string; name: string };

function prettyName(name: string) {
  if (!name) return "";
  if (!name.includes("@")) return name;
  const local = name.split("@")[0];
  if (/^\d+$/.test(local)) return "+" + local;
  return local;
}

// The text a reply shows for the message it quotes: its text or caption, a
// document's file name (WhatsApp shows the name, not "Document"), or the
// media marker.
function replyPreview(m: Message): string {
  return m.text || (m.type === "document" && m.filename) || m.preview || `[${m.type}]`;
}

// Renders the portal-side label on outgoing bubbles:
//   admin              → "Admin"
//   anything else      → bare frozen sender_name (e.g. "Test", "John")
// Returns null for messages with no role attribution (pre-feature history or
// out-of-band sends) so we don't show a useless label. "Employee" placeholder
// covers the edge case where role is set but sender_name was never frozen
// (legacy rows pre-INSERT-time attribution); new sends always carry a name.
function portalSenderLabel(m: Message): string | null {
  const role = m.senderRole;
  if (!role) return null;
  if (role === "admin") return "Admin";
  return m.senderName || "Employee";
}

// WhatsApp colours each group participant's name by person. Hash the sender's
// number (device suffix dropped) onto the 8 `--wa-sender-*` light-theme
// colours; applied via `light:` classes, so the dark theme keeps its single
// name colour.
function senderColorVar(jid: string | null | undefined): string {
  const key = String(jid || "").split("@")[0].split(":")[0];
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `var(--wa-sender-${h % 8})`;
}

function initials(name: string) {
  // Shared rule lives in @/lib/sender — names → first letters, phone-only
  // labels → last two digits, raw JIDs sanitized via prettyName first.
  return chatInitials(prettyName(name));
}

export default function ChatPanel({
  sessionId,
  chat,
  embedded = false,
  jumpRef,
  focusMessageId = null,
  onFocusHandled,
  onOpenChatAt,
  onOpenContact,
}: {
  sessionId: string;
  chat: Chat;
  embedded?: boolean;
  /**
   * Filled with a `jumpToMessage(id)` function so the search panel can scroll
   * this thread without the parent owning message state. A ref rather than a
   * prop-drilled id: jumping to the SAME message twice must re-flash it, which
   * a value prop cannot express.
   */
  jumpRef?: React.MutableRefObject<((messageId: string) => void) | null>;
  /**
   * Deep-link target (`/whatsapp?chat=&msg=`, e.g. from a ticket): once the
   * thread has loaded, page older rows out of Postgres until this message is
   * in the buffer, then scroll to it and flash it. `onFocusHandled` fires
   * after the attempt so the parent can drop the target.
   */
  focusMessageId?: string | null;
  onFocusHandled?: () => void;
  /**
   * Open another chat scrolled to one message. Tapping a quote whose original
   * lives in a different chat ("Reply privately" from a group) goes there,
   * like WhatsApp. Without it, quote taps stay inside this thread.
   */
  onOpenChatAt?: (chatId: string, messageId: string) => void;
  /**
   * Open a person's 1:1 chat with their Contact info showing (WhatsApp's
   * "View"), by phone JID. Tapping someone in a reaction's "who reacted"
   * sheet uses it; without it those rows aren't tappable.
   */
  onOpenContact?: (jid: string) => void;
}) {
  const {
    messages,
    ready: messagesReady,
    refetch,
    loadOlder,
    optimisticAdd,
    rollback,
    reconcileId,
    markFailed,
    markPending,
  } = useMessages(sessionId, chat.id);
  const { user } = useAuth();
  const { typingUsers, notifyTyping } = useTypingIndicator(chat.id);
  // The CONTACT typing on WhatsApp (distinct from a teammate typing here).
  const waTyping = useWaTyping();
  // Message id -> its author's display name, as their own bubble shows it.
  // A quote names its original by id, so a quote whose original is loaded
  // takes the name from there: renaming a contact then renames their quotes
  // too, even when the quote identifies them by a LID alias the rename
  // wasn't saved under. Client-side twin of the backend's `qm` join.
  const authorNameById = useMemo(() => {
    const byId = new Map<string, string>();
    for (const msg of messages) {
      if (!msg.id) continue;
      // WhatsApp names a quote of your own message "You".
      if (msg.fromMe) {
        byId.set(msg.id, "You");
        continue;
      }
      const n = (msg.senderName || msg.pushName || "").trim();
      if (n && !String(msg.sender || "").endsWith("@g.us")) byId.set(msg.id, n);
    }
    return byId;
  }, [messages]);
  // digits -> display name, harvested from the messages already on screen.
  // The group-participant roster (memberByDigits) keys off `mentionJid`, which
  // misses a participant whose presence arrives under a different JID form
  // (LID alias, or a `:device` suffix) — the sender names WhatsApp already
  // resolved for the visible bubbles cover those cases.
  const senderNameByDigits = useMemo(() => {
    const m = new Map<string, string>();
    // The chat's own jid is never a participant. Broken history rows carry
    // sender = <group jid> + sender_name = <group subject>, so harvesting
    // them unguarded would teach this map "120363… -> Global Admin Team" and
    // re-introduce the group-as-author bug through the quoted-name path.
    const selfDigits = String(chat.id).split("@")[0];
    const learn = (jid: string | null | undefined, name: string | null | undefined) => {
      if (!jid) return;
      if (String(jid).endsWith("@g.us")) return;
      const digits = String(jid).split("@")[0].split(":")[0];
      const clean = (name || "").trim();
      if (!digits || !clean || digits === selfDigits) return;
      if (!m.has(digits)) m.set(digits, clean);
    };
    // Pass 1 is `authorNameById`: the only bridge from a participant's LID
    // alias (how quotes identify people) to the phone-number JID the original
    // row was stored under (how bubbles identify them).
    for (const msg of messages) {
      // A resolved quote is often the ONLY place a LID-aliased participant's
      // name is available: REST getMessages resolves quoted.senderName via the
      // contacts/original-message chain, while the socket + history path ships
      // the quote with no name at all. Harvesting both forms lets a
      // socket-delivered quote borrow the name a REST-loaded sibling already
      // resolved, instead of falling back to a raw "+<lid digits>" label.
      const q = msg.quoted;
      if (q) learn(q.sender, (q.id ? authorNameById.get(q.id) : null) || q.senderName);
      if (msg.fromMe) continue;
      learn(msg.sender, msg.senderName);
    }
    return m;
  }, [messages, chat.id, authorNameById]);
  const { lock, mine: lockMine, heldByOther, acquire: takeOverLock } =
    useChatLock(chat.id);
  // Reply state — `replyTo` is the message being replied to. Set via the
  // bubble "Reply" button (long-press / hover). Cleared on send or X-click.
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  // Read by the voice recorder's onstop, a closure made when recording began.
  const replyToRef = useRef<Message | null>(null);
  replyToRef.current = replyTo;
  // Avatar reload — admin-only header button. Reuses POST /api/whatsapp/resync
  // with refreshAvatars+forceAvatarCheck so the backend re-runs the existing
  // backfillSessionAvatars batch and emits `avatar:updated` per JID. Live
  // updates flow through the existing listeners in useChats / ContactInfoPanel
  // so the chat list and active chat refresh in place — no polling, no reload.
  const [avatarReloading, setAvatarReloading] = useState(false);
  const reloadAvatars = useCallback(async () => {
    if (avatarReloading) return;
    setAvatarReloading(true);
    try {
      await notify.promise(
        postJSON<{ ok: boolean; avatarsChecked?: number; avatarsScheduled?: number }>(
          "/api/whatsapp/resync",
          { refreshAvatars: true, forceAvatarCheck: true }
        ),
        {
          loading: "Refreshing profile photos…",
          success: "Profile photos updated",
          error: "Failed to refresh avatars",
        }
      );
    } catch {
      // notify.promise already surfaced the error toast.
    } finally {
      // 2.5s lockout matches the existing Topbar resync button — backend
      // rate-limit (1 token/120s) is the real throttle; this just blocks
      // UI double-clicks.
      setTimeout(() => setAvatarReloading(false), 2500);
    }
  }, [avatarReloading]);
  // Emoji picker visibility — toggled by the smile icon. Lazy-loaded on
  // open so the emoji-mart bundle doesn't ship on first paint.
  const [emojiOpen, setEmojiOpen] = useState(false);
  // First-unread anchor: captured on chat open from chat.lastReadTs. We
  // freeze the value so new inbound messages don't shift the marker mid-
  // session — the line stays put until next chat-open.
  const [firstUnreadAnchor, setFirstUnreadAnchor] = useState<number>(0);
  // Phase 3F — attach-menu state for contact / location share. Opens a
  // small dropdown above the paperclip; clicking an item swaps in the
  // matching modal. File-attach (image/document) remains on the paperclip
  // direct-click for backward compat with muscle memory.
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [contactModalOpen, setContactModalOpen] = useState(false);
  const [locationModalOpen, setLocationModalOpen] = useState(false);
  // Forward target (Phase 3B). When set, open ForwardModal which loads
  // /api/wa/company/chats and lets the user pick destinations.
  const [forwardTarget, setForwardTarget] = useState<Message | null>(null);
  // Edit target. When set, open EditModal to edit an own outbound text
  // message; the edit is sent to WhatsApp (~15-min window) and the bubble
  // updates in place via the existing message-update event.
  const [editTarget, setEditTarget] = useState<Message | null>(null);
  // "Message info" (Read by / Delivered to) for an own outbound message. Held
  // as an id so the dialog reads the LIVE row (tick updates) and closes by
  // itself if the message leaves the thread.
  const [infoTargetId, setInfoTargetId] = useState<string | null>(null);
  const infoTarget = infoTargetId ? messages.find((x) => x.id === infoTargetId) : undefined;
  // Ticket actions, for admins / operators while Ticketing is on. In a client's
  // group (in a Group tag), "Open ticket" and "Attach to ticket" on CLIENT
  // messages; in the team's own groups (any other group), "Attach to ticket"
  // on EVERY message, an employee's included, onto an open ticket. Nothing is
  // sent to WhatsApp.
  const [canTicket, setCanTicket] = useState(false);
  const [canTeamAttach, setCanTeamAttach] = useState(false);
  useEffect(() => {
    let live = true;
    setCanTicket(false);
    setCanTeamAttach(false);
    void ticketingAccess().then((a) => {
      if (!live) return;
      setCanTicket(a.write && a.tagged.has(chat.id));
      setCanTeamAttach(a.write && !!chat.isGroup && !a.tagged.has(chat.id));
    });
    return () => {
      live = false;
    };
  }, [chat.id, chat.isGroup]);
  const openTicketFor = useCallback(
    async (m: Message) => {
      try {
        const out = await openTicket({ chatId: chat.id, messageId: m.id });
        announceTicketsChanged();
        toast.success(`${out.ticket.key} opened. It's yours; close it from Tickets.`, {
          action: { label: "View", onClick: () => window.location.assign("/tickets") },
        });
      } catch (e) {
        toast.error(apiFailure(e, "Couldn't open the ticket.").message);
      }
    },
    [chat.id]
  );
  // "Attach to ticket": a client message onto an earlier ticket of that client
  // (open or done, optionally reopening it), or a team-group message onto any
  // open ticket.
  const [attachTarget, setAttachTarget] = useState<Message | null>(null);
  // Pins are WhatsApp's own (sent to the chat, writers only); stars are this
  // user's private marks. Both come from lib/message-marks.
  const canWrite = user?.role === "admin" || user?.role === "operator";
  const { pins, starredIds, toggleStar } = useMessageMarks(chat.id);
  const pinnedIds = useMemo(() => new Set(pins.map((p) => p.messageId)), [pins]);
  const [pinTarget, setPinTarget] = useState<Message | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const confirmPin = useCallback(
    async (durationSecs: number) => {
      if (!pinTarget) return;
      setPinBusy(true);
      try {
        await pinMessage(chat.id, pinTarget.id, durationSecs);
        setPinTarget(null);
      } catch (e) {
        toast.error(apiFailure(e, "Couldn't pin the message.").message);
      } finally {
        setPinBusy(false);
      }
    },
    [chat.id, pinTarget]
  );
  const unpin = useCallback(
    (messageId: string) =>
      unpinMessage(chat.id, messageId).catch((e) =>
        toast.error(apiFailure(e, "Couldn't unpin the message.").message)
      ),
    [chat.id]
  );
  // Voice recording state (Phase 3A). MediaRecorder owns the actual
  // capture; we just track UI flags here. Recorder is started on
  // mic-click and stopped on click again (or auto-stop on tab hide).
  const [recState, setRecState] = useState<"idle" | "recording" | "uploading">(
    "idle"
  );
  const [recElapsedSec, setRecElapsedSec] = useState(0);
  const recRef = useRef<{
    recorder: MediaRecorder;
    stream: MediaStream;
    chunks: BlobPart[];
    startedAt: number;
    tick: number;
    cancelled: boolean;
  } | null>(null);
  function cancelRecording() {
    const cur = recRef.current;
    if (!cur) return;
    cur.cancelled = true;
    try {
      cur.recorder.stop();
    } catch {}
  }
  async function toggleRecording() {
    // ---- TEMP DEBUG (mic permission) — remove after diagnosis ----
    // The version tag proves which bundle is running. If you click the mic and
    // do NOT see "[voice-debug v3]" in the console, you are on a STALE bundle
    // (hard-refresh / restart) and any old dialog is from old code.
    // eslint-disable-next-line no-console
    console.log("[voice-debug v3] mic clicked; recState=", recState);
    // ---- /TEMP DEBUG ----
    if (recState === "uploading") return;
    if (recState === "recording") {
      try {
        recRef.current?.recorder.stop();
      } catch {}
      return;
    }
    // Pre-flight 1 — secure context. getUserMedia ONLY exists on https://,
    // http://localhost, or http://127.0.0.1. Opened via a LAN IP / hostname /
    // another device it is missing or refuses, and the OLD code mislabeled
    // that as "blocked". Detect it explicitly and name the real origin.
    const host =
      typeof window !== "undefined" ? window.location?.hostname || "" : "";
    const secureCtx =
      typeof window !== "undefined" &&
      (window.isSecureContext === true ||
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1");
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      !secureCtx
    ) {
      const origin =
        typeof window !== "undefined" ? window.location?.origin || "" : "";
      alert(
        "Microphone unavailable — this page is not a secure context" +
          (origin ? " (" + origin + ")" : "") +
          ".\n\nVoice recording requires https://… or http://localhost. " +
          "If you opened the app by IP address or from another device, open " +
          "http://localhost:3000 on this PC, or serve the app over HTTPS.",
      );
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      alert("This browser does not support MediaRecorder. Try Chrome, Edge, or Firefox.");
      return;
    }
    // Pre-flight 2 — read the permission state purely as ADVISORY context for
    // the error message below. It is rechecked on every click (this function
    // runs per click) and is NEVER used to gate the request: the Permissions
    // API can report a stale / profile-specific / device-diverging "denied"
    // even when the mic is actually allowed, and short-circuiting on it would
    // both suppress the "prompt" popup and wrongly block users who allowed it.
    // The "microphone" descriptor is unsupported in some browsers (Firefox) →
    // guard it; "unknown" is fine, we proceed regardless.
    let micPerm: PermissionState | "unknown" = "unknown";
    try {
      if (navigator.permissions?.query) {
        const st = await navigator.permissions.query({
          name: "microphone" as PermissionName,
        });
        micPerm = st.state;
      }
    } catch {
      micPerm = "unknown";
    }
    // eslint-disable-next-line no-console
    console.log("[voice-debug v3] permissions.query state =", micPerm, "(advisory only — NOT used to block)");
    // NOTE: intentionally NO `if (micPerm === "denied") return` here.
    // getUserMedia below is the single source of truth — it shows the popup on
    // "prompt", starts immediately on "granted", and throws NotAllowedError on
    // a genuine "denied", which the catch turns into the blocked message. That
    // is the ONLY path that surfaces the blocked message (Case 3).
    // eslint-disable-next-line no-console
    console.log("[voice-debug v3] calling getUserMedia({ audio: true })…");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // eslint-disable-next-line no-console
      console.log("[voice-debug v3] getUserMedia SUCCESS — recording will start");
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = async () => {
        const cur = recRef.current;
        recRef.current = null;
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch {}
        if (cur?.tick) {
          window.clearInterval(cur.tick);
        }
        // User hit cancel → discard the buffer, do not upload.
        if (cur?.cancelled) {
          setRecState("idle");
          setRecElapsedSec(0);
          return;
        }
        const blob = new Blob(chunks, { type: mime });
        if (blob.size < 1024) {
          setRecState("idle");
          setRecElapsedSec(0);
          return;
        }
        setRecState("uploading");
        // Recorded length for the optimistic bubble (state can be stale inside
        // this closure, so derive from the recorder's start time).
        const durationSec = cur?.startedAt
          ? Math.max(1, Math.round((Date.now() - cur.startedAt) / 1000))
          : recElapsedSec;
        // Replying? The voice note goes out as the reply, as on WhatsApp.
        const reply = replyToRef.current;
        setReplyTo(null);
        // Optimistic voice bubble — identical pattern to sendText/sendFile so
        // voice notes get instant feedback + the same failed/retry parity.
        const tempId = `local-${Date.now()}`;
        const optimistic: Message = {
          id: tempId,
          chatId: chat.id,
          fromMe: true,
          ts: Date.now(),
          type: "audio",
          durationSeconds: durationSec,
          mimetype: mime,
          status: 1,
          mediaDownloaded: false,
          senderRole: user?.role,
          senderId: user?.id,
          senderName: user?.displayName || user?.username,
          quoted: reply
            ? {
                id: reply.id,
                chatId: reply.chatId,
                sender: reply.sender || null,
                preview: replyPreview(reply),
                type: reply.type,
              }
            : null,
        };
        optimisticAdd(optimistic);
        const form = new FormData();
        form.append("chatId", chat.id);
        form.append(
          "file",
          new File([blob], `voice-${Date.now()}.webm`, { type: mime })
        );
        if (reply) {
          form.append(
            "quoted",
            JSON.stringify({ id: reply.id, chatId: reply.chatId, sender: reply.sender || null })
          );
        }
        try {
          const resp = (await postForm(`/api/wa/company/send/voice`, form)) as
            | { ok?: boolean; id?: string | null }
            | undefined;
          // Adopt the Baileys id so the upsert echo dedupes cleanly.
          if (resp?.id) reconcileId(tempId, resp.id);
        } catch (e: any) {
          // Keep the bubble and flag it failed (sticky) so the agent can Retry
          // — same handling as a failed text/media send.
          markFailed(tempId);
        } finally {
          setRecState("idle");
          setRecElapsedSec(0);
        }
      };
      const tick = window.setInterval(() => {
        setRecElapsedSec((s) => s + 1);
      }, 1000);
      recRef.current = {
        recorder,
        stream,
        chunks,
        startedAt: Date.now(),
        tick,
        cancelled: false,
      };
      recorder.start(250);
      setRecState("recording");
      setRecElapsedSec(0);
    } catch (e: any) {
      // getUserMedia surfaces distinct DOMException names per failure mode.
      // Map each to actionable guidance — and ALWAYS append the raw
      // name+message so the true cause is visible, never guessed. The earlier
      // `micPerm` pre-check disambiguates a real site-block from a dismissed
      // prompt for the NotAllowedError case.
      const name = e?.name || "UnknownError";
      const msg = e?.message || String(e);
      // Diagnostic breadcrumb for devtools — survives even if the user closes
      // the alert. Tells us name + message + the queried permission state.
      // eslint-disable-next-line no-console
      console.error("[voice-debug v3] getUserMedia FAILURE", { name, message: msg, micPerm });
      let hint = "";
      if (name === "NotAllowedError") {
        hint =
          micPerm === "prompt" || micPerm === "unknown"
            ? "Microphone prompt was dismissed or denied. Click the mic button " +
              "again and choose Allow."
            : "Microphone access was denied for this site. Click the tune/lock " +
              "icon in the address bar → Site settings → Microphone → Allow, then reload.";
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        hint = "No microphone detected. Plug one in or pick a different input device.";
      } else if (name === "NotReadableError" || name === "AbortError") {
        hint =
          "The microphone failed to start — another app (Zoom, Teams, OBS, a " +
          "second tab…) may be holding it. Close it and try again.";
      } else if (name === "SecurityError") {
        hint = "Recording needs a secure context (HTTPS or http://localhost).";
      } else {
        hint = "Could not open the microphone.";
      }
      // Raw error appended so we finally see WHAT failed on a clean localhost.
      alert(hint + "\n\n(" + name + ": " + msg + ")");
    }
  }
  // Auto-stop on tab hide so a forgotten recording doesn't keep the mic on.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== "visible" && recRef.current) {
        try {
          recRef.current.recorder.stop();
        } catch {}
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  // Canned reply popover. Populated lazily from /api/wa/company/canned
  // when the user types `/<shortcut>` in the composer.
  const [cannedList, setCannedList] = useState<Array<{
    id: number;
    shortcut: string;
    body: string;
  }>>([]);
  // Drafts (lib/drafts.ts), like WhatsApp: each chat keeps its own unsent
  // text. The component stays MOUNTED across chat switches (only the `chat`
  // prop swaps), so on a switch the previous chat's pending text is saved
  // first, then this chat's draft and its tracked @mentions are restored;
  // never the previous chat's text leaking in. Typing saves after a short
  // pause; a send clears the text, which deletes the draft.
  const draftUserId = user?.id ?? null;
  const pendingDraftRef = useRef<{ chatId: string; text: string; mentions: MentionUser[] } | null>(null);
  // The render right after a switch still holds the old chat's text: don't record it.
  const skipDraftRecordRef = useRef(false);
  const flushDraftRef = useRef(() => {});
  flushDraftRef.current = () => {
    const p = pendingDraftRef.current;
    pendingDraftRef.current = null;
    if (p && draftUserId != null) saveDraft(draftUserId, p.chatId, p.text, p.mentions);
  };
  // Reset the composer + transient chat-scoped UI whenever the active chat
  // changes, restoring this chat's draft. Mirrors the post-send clear in `sendComposer`.
  useEffect(() => {
    flushDraftRef.current();
    skipDraftRecordRef.current = true;
    const draft = draftUserId != null ? getDraft(draftUserId, chat.id) : null;
    setFirstUnreadAnchor(chat.lastReadTs || 0);
    setReplyTo(null);
    setEmojiOpen(false);
    setText(draft?.text ?? "");
    setMentionTracked(draft?.mentions ?? []);
    setMentionTok(null);
  }, [chat.id]);
  useEffect(() => {
    getJSON<Array<{ id: number; shortcut: string; body: string }>>(
      "/api/wa/company/canned"
    )
      .then(setCannedList)
      .catch(() => setCannedList([]));
  }, []);
  // Declared before `cannedMatch` useMemo + `applyCanned` so neither
  // hits a TDZ on `text`/`setText` during the render-phase factory call.
  const [text, setText] = useState("");
  // Match a leading /token typed by the user — match is case-insensitive
  // and only fires when the user is at the START of the textarea (so a
  // mid-sentence "/" doesn't trigger).
  const cannedMatch = useMemo(() => {
    const m = /^\/([A-Za-z0-9_-]{1,60})$/.exec(text.trim());
    if (!m) return [];
    const needle = m[1].toLowerCase();
    return cannedList
      .filter((c) => c.shortcut.toLowerCase().startsWith(needle))
      .slice(0, 8);
  }, [text, cannedList]);
  async function applyCanned(c: { id: number; body: string }) {
    setText(c.body);
    setEmojiOpen(false);
    taRef.current?.focus();
    // Best-effort usage_count bump.
    postJSON(`/api/wa/company/canned/${c.id}/use`, {}).catch(() => {});
  }
  const [sending, setSending] = useState(false);
  // AI writing help (suggestion only; never sends). The refs let the async
  // handler see the live draft/chat, so a late result never overwrites text
  // typed meanwhile or lands in another chat.
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiStyles, setAiStyles] = useState<AiStyle[]>([]);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  // Professional expands in place into the list of styles.
  const [aiProOpen, setAiProOpen] = useState(false);
  const [improving, setImproving] = useState<ImproveMode | null>(null);
  const textRef = useRef(text);
  useEffect(() => {
    textRef.current = text;
  }, [text]);
  const chatIdRef = useRef(chat.id);
  useEffect(() => {
    chatIdRef.current = chat.id;
  }, [chat.id]);
  useEffect(() => {
    aiConfig().then((c) => {
      setAiEnabled(c.improve);
      setAiStyles(c.styles);
    });
  }, []);
  useEffect(() => {
    if (!aiMenuOpen) {
      setAiProOpen(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAiMenuOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [aiMenuOpen]);
  // The last "professional" rewrite still sitting untouched in the box.
  // While it is, picking another style rewrites the ORIGINAL draft (`base`)
  // instead of the AI's own output, so switching styles never drifts away
  // from what the agent wrote. `styleIndex` marks the applied style.
  const proRef = useRef<{ chatId: string; base: string; styleIndex: number; result: string } | null>(null);
  const proCurrent =
    proRef.current && proRef.current.chatId === chat.id && proRef.current.result === text
      ? proRef.current
      : null;
  // Per-chat history-load state. Reset on chat.id change below so a
  // pending load in Chat A never leaks "Loading…" into Chat B if the
  // user navigates away mid-fetch.
  const [loadingHistory, setLoadingHistory] = useState(false);
  // `hasMoreHistory` flips false after a load-earlier call that yielded
  // zero new rows — i.e. WhatsApp has nothing older for this chat.
  // Reset on chat switch.
  const [hasMoreHistory, setHasMoreHistory] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const docRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLInputElement>(null);
  // Live transfer state per optimistic message id. Cleared on success/failure
  // so a finished bubble shows its tick, not a stale ring. `abort` cancels the
  // in-flight XHR when the user hits the X.
  const [uploads, setUploads] = useState<
    Record<string, { pct: number; size: number; abort?: () => void }>
  >({});
  // A failed media send must be retryable, so the File has to outlive the
  // failed attempt — the retry path re-reads it from here (m.mediaUrl is not
  // usable: nothing was ever persisted server-side).
  const pendingUploadsRef = useRef<
    Map<string, { file: File; caption: string; mentions: CaptionMention[]; reply: Message | null }>
  >(new Map());
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // --- Staged attachments (WhatsApp-style preview) ---------------------------
  // Files picked with the paperclip's "Photos & videos" / "Document", pasted
  // from the clipboard or added with the gallery's "+" wait here until the user
  // hits Enter / Send. Each file has its OWN caption, as on WhatsApp: the
  // composer edits the caption of the file shown large (`activePasted`), and
  // switching thumbnails stores that text in the file's `caption` and loads the
  // next file's (selectPasted). Sending reuses the existing /send/media pipeline,
  // one upload per file with its own caption, so there is NO API change. Each
  // entry gets a stable `id` (list key + per-item remove) and an `url` object URL
  // for the image/video preview (null otherwise), always revoked on remove /
  // send / chat-switch / unmount to avoid leaks.
  type PastedAttachment = {
    id: string;
    file: File;
    url: string | null;
    isImage: boolean;
    isVideo: boolean;
    /** Stored caption; the active file's live caption is the composer text. */
    caption: string;
  };
  const [pastedAttachments, setPastedAttachments] = useState<PastedAttachment[]>(
    []
  );
  // Which staged file is the large preview in the WhatsApp-style gallery.
  // A plain derive (find by id, fallback to first) keeps it valid as items
  // are added/removed — no effect needed.
  const [activePasteId, setActivePasteId] = useState<string | null>(null);
  const activePasted =
    pastedAttachments.find((a) => a.id === activePasteId) ?? pastedAttachments[0] ?? null;
  // While files are staged the panel is WhatsApp's media preview: the composer
  // turns into the caption box under the preview, with the thumbnails and the
  // send button below it.
  const staging = pastedAttachments.length > 0;
  // Esc closes the preview, as on WhatsApp Web. Claimed on `document` with
  // preventDefault so the widget's window-level Esc doesn't also close the
  // chat; an Esc already used (e.g. by the mention list) is left alone.
  useEffect(() => {
    if (!staging) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setPastedAttachments((cur) => {
        for (const a of cur) if (a.url) URL.revokeObjectURL(a.url);
        return [];
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [staging]);
  // Hidden multi-file input behind the gallery's "add more" (+) tile — stages
  // more files into the SAME batch.
  const pasteAddRef = useRef<HTMLInputElement>(null);
  // Mirror of every live preview object URL so the unmount cleanup can revoke
  // them all without depending on state (stale in the unmount closure).
  const pastedUrlsRef = useRef<string[]>([]);
  useEffect(() => {
    pastedUrlsRef.current = pastedAttachments
      .map((a) => a.url)
      .filter((u): u is string => !!u);
  }, [pastedAttachments]);
  // Drop a half-composed paste when the active chat changes (it belonged to the
  // previous conversation) and revoke its preview URL.
  useEffect(() => {
    setPastedAttachments((cur) => {
      for (const a of cur) if (a.url) URL.revokeObjectURL(a.url);
      return [];
    });
  }, [chat.id]);
  // Final memory-leak guard: revoke every remaining preview URL on unmount.
  useEffect(
    () => () => {
      for (const u of pastedUrlsRef.current) URL.revokeObjectURL(u);
    },
    []
  );
  // Snapshot of scroll geometry taken right before a load-earlier
  // request fires. Consumed by the auto-scroll effect AFTER the
  // prepended messages render so we can adjust scrollTop by the height
  // delta — without this, prepending 50 messages would visually yank
  // the user away from the message they were reading.
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null);
  // Guards for the Postgres-backed older-message pager (pageOlderFromDb).
  // `dbExhausted` latches per chat so a thread whose DB history is fully
  // loaded stops re-querying on every scroll frame.
  const autoFillingRef = useRef(false);
  const dbExhaustedRef = useRef(false);
  // Synchronous mirror of `messages` so the deferred load-earlier
  // post-check can observe the latest length without waiting for React
  // to re-render the captured closure.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // ----- teammate @mention picker (composer) -----
  // Reuses the same roster + helpers as the Internal Notes picker. The dropdown
  // opens on an `@token` before the caret; selecting inserts `@DisplayName` and
  // records the { userId } so the post-send notify (and overlay highlight) know
  // it's a real mention, not plain text. The WhatsApp send itself is unchanged.
  // WhatsApp-style mentions: picker lists the current GROUP's participants.
  // Empty for 1-to-1 chats (no dropdown shown there). `memberByDigits` lets the
  // bubble resolve an "@<number>" wire token back to the member's name.
  const {
    filter: filterMentions,
    nameSet: teamNameSet,
    byDigits: memberByDigits,
  } = useGroupParticipants(chat.id);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [mentionTok, setMentionTok] = useState<{ query: string; start: number } | null>(
    null
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionTracked, setMentionTracked] = useState<MentionUser[]>([]);
  // Record the composer text as this chat's draft; saved after a 400 ms pause
  // (the chat list re-renders on each save), and flushed at once on a chat
  // switch or when the panel unmounts.
  useEffect(() => {
    if (skipDraftRecordRef.current) {
      skipDraftRecordRef.current = false;
      return;
    }
    pendingDraftRef.current = { chatId: chat.id, text, mentions: mentionTracked };
    const t = window.setTimeout(() => flushDraftRef.current(), 400);
    return () => window.clearTimeout(t);
  }, [text, mentionTracked, chat.id]);
  useEffect(() => () => flushDraftRef.current(), []);
  // Participants still @-named in a media caption → the `mentions` field of
  // /send/media (the same filter sendText applies before /send/text).
  const captionMentions = (caption: string): CaptionMention[] =>
    reconcileMentions(caption, mentionTracked)
      .filter((m) => !!m.jid)
      .map((m) => ({ jid: m.jid as string, name: m.displayName }));

  const mentionCandidates = useMemo(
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
      const { text: nextText, caret: newCaret } = applyMention(
        el.value,
        { start: mentionTok.start, caret },
        { userId: c.userId, displayName: c.displayName }
      );
      setText(nextText);
      // eslint-disable-next-line no-console
      console.info("[Mention] Selected participant", {
        displayName: c.displayName,
        jid: c.mentionJid ?? null,
      });
      setMentionTracked((cur) =>
        cur.some((m) => m.displayName === c.displayName)
          ? cur
          : [
              ...cur,
              { userId: c.userId, displayName: c.displayName, jid: c.mentionJid },
            ]
      );
      setMentionTok(null);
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

  // Clear unread on open. Fire-and-forget — UI doesn't block on it.
  // 403 (viewer role) is silently ignored so viewers can still open chats.
  useEffect(() => {
    postJSON(`/api/wa/company/read/${encodeURIComponent(chat.id)}`, {}).catch(() => {});
  }, [chat.id]);

  // Live-keep-read: if the user has this chat open AND the tab is visible,
  // every inbound message that grows the buffer must also re-mark-read so
  // the backend's unread counter (and the sidebar badge fed by chat:update)
  // doesn't bump while the user is staring at the conversation. Sound +
  // desktop popup are already suppressed upstream by NotificationProvider's
  // isReadingNow check; this closes the corresponding gap on the badge.
  // Fire-and-forget; mark-read is idempotent server-side.
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (messages.length === 0) return;
    if (document.visibilityState !== "visible") return;
    postJSON(`/api/wa/company/read/${encodeURIComponent(chat.id)}`, {}).catch(() => {});
  }, [messages.length, chat.id]);

  // Tab returning to foreground while this chat is open: catch up the
  // unread counter that bumped while the tab was hidden. Mirrors the
  // visibility-driven REST refetch already in useMessages — same trigger,
  // different side effect. Without this, the user comes back to a chat
  // they're already viewing but the sidebar still shows N unread until
  // they re-open the chat.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      if (messagesRef.current.length === 0) return;
      postJSON(`/api/wa/company/read/${encodeURIComponent(chat.id)}`, {}).catch(() => {});
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [chat.id]);

  // Auto-scroll only when the user is already near the bottom (200px
  // threshold). Without this, every incoming message yanks the viewport
  // away from older messages the user is currently reading.
  //
  // The ref tracks the user's last-known scroll position. On the very
  // first render `wasNearBottomRef.current` is true (default) so the
  // initial chat-open snap-to-bottom still works; once the user scrolls
  // up, the onScroll handler flips the flag false and subsequent appends
  // leave the scroll position alone.
  const wasNearBottomRef = useRef(true);
  // Jump-to-latest affordance. `showJump` mirrors wasNearBottomRef as STATE
  // because a ref can't drive a render; `unseenCount` is how many inbound
  // messages landed while the user was scrolled up, so the pill can say "3"
  // instead of just pointing down. `lastMsgIdRef` is what makes the count
  // honest: it distinguishes a genuinely NEW tail message from a "Load
  // earlier" prepend (which grows messages.length without adding anything at
  // the bottom) and from our own outbound sends.
  const [showJump, setShowJump] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);
  const lastMsgIdRef = useRef<string | null>(null);
  // Switching chats: reset to "stick to bottom" so opening a new chat
  // snaps to the latest message regardless of where the user had
  // scrolled in the previous chat. Also clear per-chat history state
  // — a "Loading…" indicator from the previous chat must never bleed
  // into the new chat's button.
  useEffect(() => {
    wasNearBottomRef.current = true;
    setLoadingHistory(false);
    setHasMoreHistory(true);
    prependScrollRef.current = null;
    autoFillingRef.current = false;
    dbExhaustedRef.current = false;
    // The pill is per-chat state: opening a new chat snaps to the bottom, so
    // a stale "5 new" from the previous conversation must not ride along.
    setShowJump(false);
    setUnseenCount(0);
    lastMsgIdRef.current = null;
  }, [chat.id]);
  /**
   * Pull the next page of older messages out of Postgres.
   *
   * The thread only ever held the most recent ~200 rows even when the DB had
   * a month of history sitting right there, so reading further back meant
   * pressing "Load earlier" — which asks WHATSAPP to re-send messages we
   * already stored. That is the anti-ban-sensitive path (2026-08-17), and it
   * is the wrong tool for rows Postgres can return from an index in
   * milliseconds. Scrolling up now pages the DB instead; the WhatsApp fetch
   * is reserved for history the DB genuinely does not have.
   *
   * Returns rows added, so callers can tell "paged" from "DB exhausted".
   */
  const pageOlderFromDb = useCallback(
    async (limit = 200): Promise<number> => {
      if (autoFillingRef.current || dbExhaustedRef.current) return 0;
      if (messagesRef.current.length === 0) return 0;
      autoFillingRef.current = true;
      const el = scrollRef.current;
      // Anchor the viewport BEFORE the prepend so the rows the user is
      // reading stay put instead of jumping down by the new page's height.
      if (el) {
        prependScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
      }
      try {
        const added = await loadOlder(limit);
        if (added === 0) {
          dbExhaustedRef.current = true;
          prependScrollRef.current = null;
        }
        return added;
      } finally {
        autoFillingRef.current = false;
      }
    },
    [loadOlder]
  );

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Infinite scroll upward, WhatsApp-style: near the top, quietly pull the
    // next DB page. Guarded by autoFillingRef so a handler firing every frame
    // issues one request, not dozens.
    if (el.scrollTop < 400 && !autoFillingRef.current && !dbExhaustedRef.current) {
      void pageOlderFromDb();
    }
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
    wasNearBottomRef.current = near;
    // Same 200px threshold that governs auto-stick, so the pill appears at
    // exactly the moment the thread stops following new messages — one rule,
    // no window where it silently neither sticks nor offers the jump.
    // Both setters are no-op re-renders when the value is unchanged, which is
    // the common case for a scroll handler firing every frame.
    setShowJump(!near);
    if (near) setUnseenCount(0);
  }, [pageOlderFromDb]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (process.env.NEXT_PUBLIC_DEBUG_MESSAGES === "1") {
      // eslint-disable-next-line no-console
      console.debug(
        `[RENDERED] chatId=${chat.id} count=${messages.length} stickToBottom=${wasNearBottomRef.current}`
      );
    }
    // Scroll-preservation path. When a "Load earlier" prepend lands,
    // the buffer's scrollHeight grew at the TOP — we shift scrollTop by
    // the delta so the message the user was reading stays under their
    // cursor. Skips the snap-to-bottom branch entirely on this pass.
    const prep = prependScrollRef.current;
    if (prep) {
      const delta = el.scrollHeight - prep.height;
      if (delta > 0) {
        el.scrollTop = prep.top + delta;
      }
      prependScrollRef.current = null;
      return;
    }
    // Did the TAIL change? Comparing the last id (not the length) keeps
    // prepends and in-place edits from inflating the badge.
    const last = messages[messages.length - 1];
    const lastId = last ? String(last.id) : null;
    if (lastId !== lastMsgIdRef.current) {
      const firstPaint = lastMsgIdRef.current === null;
      lastMsgIdRef.current = lastId;
      // Only count what the user hasn't seen: someone else's message, arriving
      // while they are scrolled away. Our own sends scroll into view anyway.
      if (!firstPaint && !wasNearBottomRef.current && last && !last.fromMe) {
        setUnseenCount((c) => c + 1);
        setShowJump(true);
      }
    }
    if (wasNearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight });
    }
  }, [messages.length, chat.id]);

  // Picking "Reply" should leave you ready to TYPE — the reply bar appearing
  // with focus still on the (now dismissed) action menu means the next
  // keystroke goes nowhere, so you have to click the box before writing.
  //
  // The focus is deferred one frame on purpose: `setReplyTo` re-renders the
  // panel with the reply bar inserted above the composer, and the menu's
  // overlay unmounts in that same commit. Focusing synchronously would target
  // the textarea at its pre-shift position and can be undone by the dismissal
  // stealing focus back. rAF runs after that commit is painted.
  const startReply = useCallback((m: Message) => {
    setReplyTo(m);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      // Caret to the end, so replying with a half-typed draft appends rather
      // than dropping the cursor at position 0.
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    });
  }, []);

  // Tapping the pill: smooth-scroll to the newest message and hand control
  // back to the auto-stick path, so the thread follows live traffic again.
  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    wasNearBottomRef.current = true;
    setUnseenCount(0);
    setShowJump(false);
  }, []);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
  }, [text]);

  async function loadEarlier() {
    if (loadingHistory) return;
    // Pin the chat id at click time. Every subsequent step re-checks
    // against it so a user who switches to Chat B mid-fetch never sees
    // Chat A's older messages appear in Chat B and never sees Chat A's
    // "Loading…" indicator stuck on Chat B's button.
    const requestedChatId = chat.id;
    // Postgres first. Only when the DB has nothing older do we spend a
    // WhatsApp history fetch — that call re-delivers messages over the wire
    // and is rate-limited for anti-ban reasons, so it must never be used to
    // fetch rows we already have on disk.
    const fromDb = await pageOlderFromDb(200);
    if (fromDb > 0 || chat.id !== requestedChatId) return;
    const el = scrollRef.current;
    if (el) {
      prependScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    }
    const lengthBefore = messagesRef.current.length;
    setLoadingHistory(true);
    try {
      await postJSON(
        `/api/wa/company/history/${encodeURIComponent(requestedChatId)}?count=50`,
        {}
      );
      // Baileys streams the history page back through `messaging-history.set`
      // → `_persistIncomingMessage` → DB. Give it a short window then
      // refetch from REST so the new rows surface in this chat panel.
      setTimeout(async () => {
        if (chat.id !== requestedChatId) {
          // User switched chats while we were waiting. Bail without
          // touching the new chat's state.
          prependScrollRef.current = null;
          setLoadingHistory(false);
          return;
        }
        try {
          await refetch();
        } finally {
          if (chat.id !== requestedChatId) {
            // Late switch during the refetch round-trip.
            prependScrollRef.current = null;
            setLoadingHistory(false);
            return;
          }
          // Defer the no-more-history check to next paint so React has
          // a tick to commit the refetch's setMessages. messagesRef
          // mirrors state synchronously, so reading .length here will
          // reflect the post-commit count.
          setTimeout(() => {
            if (chat.id !== requestedChatId) {
              prependScrollRef.current = null;
              setLoadingHistory(false);
              return;
            }
            if (messagesRef.current.length <= lengthBefore) {
              // Zero rows added → WhatsApp has nothing older for this
              // chat. Hide the button.
              setHasMoreHistory(false);
              prependScrollRef.current = null;
            }
            setLoadingHistory(false);
          }, 200);
        }
      }, 1500);
    } catch (e: any) {
      alert("load failed: " + e.message);
      setLoadingHistory(false);
      prependScrollRef.current = null;
    }
  }

  async function sendText() {
    const body = text.trim();
    if (!body || sending) return;
    // Stop the typing indicator before the network round-trip so other
    // agents don't see "X is typing…" lingering after the message lands.
    notifyTyping(false);
    setSending(true);
    // Snapshot the reply target so an async race (user clicks X mid-send)
    // doesn't lose the quote.
    const replyingTo = replyTo;
    // Resolve @-mentions up front (reconciled against the sent body) so the
    // optimistic bubble stores the WhatsApp-WIRE text ("@Name" -> "@<digits>")
    // that the backend persists and the socket echoes. mergeIncoming dedups the
    // echo onto the optimistic row by EXACT text — storing the display "@Name"
    // instead made a mention send flash a duplicate "ghost bubble" for 1-2s until
    // reconcile/refetch collapsed it. The bubble still renders "@Name" because it
    // carries `mentions` (MessageBodyText resolves the "@<digits>" token).
    const reconciledMentions = reconcileMentions(body, mentionTracked);
    let optimisticText = body;
    const optimisticMentions: NonNullable<Message["mentions"]> = [];
    for (const m of [...reconciledMentions]
      .filter((mm) => mm.jid && mm.displayName)
      .sort(
        (a, b) =>
          (b.displayName as string).length - (a.displayName as string).length
      )) {
      const digits = String(m.jid).split("@")[0];
      if (!digits) continue;
      optimisticText = optimisticText
        .split("@" + m.displayName)
        .join("@" + digits);
      optimisticMentions.push({
        digits,
        jid: m.jid as string,
        name: m.displayName as string,
        phone: null,
      });
    }
    // Optimistic insert: render the bubble immediately. The server-side
    // `message` event dedupes by id (or by wire text, above) when it arrives.
    const tempId = `local-${Date.now()}`;
    const optimistic: Message = {
      id: tempId,
      chatId: chat.id,
      fromMe: true,
      ts: Date.now(),
      type: "text",
      text: optimisticText,
      status: 1,
      // Mirror the attribution the backend will freeze on this row so the
      // sender label renders instantly. The hr_employees.name (friendlier
      // than `username`) lands on the next refetch via mergeBatch.
      senderRole: user?.role,
      senderId: user?.id,
      senderName: user?.displayName || user?.username,
      ...(optimisticMentions.length ? { mentions: optimisticMentions } : {}),
      quoted: replyingTo
        ? {
            id: replyingTo.id,
            chatId: replyingTo.chatId,
            sender: replyingTo.sender || null,
            preview: replyPreview(replyingTo),
            type: replyingTo.type,
          }
        : null,
    };
    optimisticAdd(optimistic);
    // WhatsApp mention metadata — participant mentions carry a JID. Sent to the
    // backend so the outbound WAMessage tags the participant for real.
    const waMentions = reconciledMentions
      .filter((m) => !!m.jid)
      .map((m) => ({ jid: m.jid as string, name: m.displayName }));
    if (waMentions.length) {
      // eslint-disable-next-line no-console
      console.info("[Mention] Mention JIDs attached", waMentions);
    }
    // [Mention][Trace] stages 1-4: picker output → tracked objects →
    // serialization → API payload. Fires for any "@"-bearing send so we can see
    // whether the dropdown selection actually produced a JID.
    if (body.includes("@")) {
      // eslint-disable-next-line no-console
      console.info("[Mention][Trace] serialization", {
        finalText: body,
        chatId: chat.id,
        trackedMentions: mentionTracked,
        waMentions,
        willSendMentions: waMentions.length > 0,
      });
    }
    // Only PORTAL-user mentions (with a userId) trigger an in-app teammate
    // alert — WhatsApp participants have no portal account.
    const mentionsToNotify = reconciledMentions
      .filter((m) => typeof m.userId === "number")
      .map((m) => ({ userId: m.userId as number }));
    setText("");
    setReplyTo(null);
    setEmojiOpen(false);
    setMentionTracked([]);
    setMentionTok(null);
    try {
      const resp = await postJSON<{ ok: boolean; id?: string | null }>(
        `/api/wa/company/send/text`,
        {
          chatId: chat.id,
          text: body,
          quoted: replyingTo
            ? {
                id: replyingTo.id,
                chatId: replyingTo.chatId,
                sender: replyingTo.sender || null,
              }
            : null,
          // Additive: real WhatsApp mention metadata. Omitted when no
          // participant was @-picked, so plain sends are byte-identical.
          ...(waMentions.length ? { mentions: waMentions } : {}),
        }
      );
      // Adopt the Baileys-assigned id so the upsert echo dedupes cleanly
      // instead of producing a duplicate bubble.
      if (resp?.id) reconcileId(tempId, resp.id);
      // Additive teammate-mention alert — fired AFTER the send above, never
      // touching it. Only notifies users actually picked from the dropdown.
      if (resp?.id && mentionsToNotify.length) {
        postJSON(`/api/wa/company/collab/mention-notify`, {
          chatId: chat.id,
          messageId: resp.id,
          mentions: mentionsToNotify,
          preview: body,
        }).catch(() => {});
      }
    } catch (e: any) {
      // The POST itself errored (backend unreachable / rejected) — the send
      // did not reach the queue. Keep the bubble but flag it failed so the
      // agent gets a sticky failed indicator + retry instead of a vanishing
      // message. (A WhatsApp-offline send does NOT land here — the backend
      // queues it and returns 200, so the bubble simply stays on its clock.)
      markFailed(tempId);
    } finally {
      setSending(false);
    }
  }

  // Retry a failed outgoing message. Two cases:
  //   * local-* id  → the original POST never reconciled (backend unreachable);
  //                   re-POST the same content. Media can't be re-sent this way
  //                   (the File is gone), so only text is retried client-side.
  //   * real id     → the send was queued then dead-lettered by the outbox;
  //                   POST /send/retry replays it from the durable server copy
  //                   (works for text AND media, even after a backend restart).
  async function retryMessage(m: Message) {
    if (String(m.id).startsWith("local-")) {
      // Media: the original File was kept alive on failure, so re-run the very
      // same upload under the same id. Previously this bailed out ("the File is
      // gone") and a failed attachment could not be retried at all.
      if (m.type !== "text") {
        const held = pendingUploadsRef.current.get(String(m.id));
        if (!held) {
          alert(
            "This attachment can no longer be retried — the file was released when the page reloaded. Please attach it again."
          );
          return;
        }
        await uploadOneFile(held.file, held.caption, 0, String(m.id), held.mentions, held.reply);
        return;
      }
      markPending(m.id);
      try {
        const resp = await postJSON<{ ok: boolean; id?: string | null }>(
          `/api/wa/company/send/text`,
          {
            chatId: chat.id,
            text: m.text || "",
            quoted: m.quoted
              ? { id: m.quoted.id, chatId: m.quoted.chatId, sender: m.quoted.sender || null }
              : null,
            // The optimistic text is already "@<digits>"; resend the tags with it.
            ...(m.mentions?.length
              ? {
                  mentions: m.mentions.map((mm) => ({ jid: mm.jid, name: mm.name || mm.digits })),
                }
              : {}),
          }
        );
        if (resp?.id) reconcileId(m.id, resp.id);
      } catch {
        markFailed(m.id);
      }
      return;
    }
    markPending(m.id);
    try {
      await postJSON(`/api/wa/company/send/retry`, { chatId: m.chatId, msgId: m.id });
    } catch (e: any) {
      markFailed(m.id);
      alert("retry failed: " + (e?.message || ""));
    }
  }

  // ----- search: scroll to a message and flash it -----
  // `nonce` forces the highlight to replay when the SAME message is jumped to
  // twice: React bails on an identical state value, so the CSS animation would
  // never restart and the second tap would look like nothing happened.
  const [flash, setFlash] = useState<{ id: string; nonce: number } | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Scrolls to a rendered message and flashes it; false when it isn't
   * rendered. The anchor is its own wrapper, or the album grid that draws it
   * (only an album's lead row gets a wrapper of its own).
   */
  const scrollToRendered = useCallback((messageId: string): boolean => {
    const id = CSS.escape(messageId);
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"], [data-album-ids~="${id}"]`);
    if (!el) return false;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlash({ id: el.dataset.msgId ?? messageId, nonce: Date.now() });
    clearTimeout(flashTimer.current ?? undefined);
    flashTimer.current = setTimeout(() => setFlash(null), 1600);
    return true;
  }, []);

  // Jump to a message that may be older than the loaded window (a quoted
  // reply, a search hit, a deep link). Asks the server where and when it was
  // sent (`/locate`), then pages this thread out of POSTGRES only (never the
  // anti-ban-sensitive WhatsApp history fetch) until it is loaded, then
  // scrolls to it. A newer jump, or switching chats, cancels an older one.
  // `openElsewhere` (quote taps) opens the chat that really holds it.
  const revealSeqRef = useRef(0);
  const revealMessage = useCallback(
    async (messageId: string, openElsewhere?: (chatId: string, messageId: string) => void) => {
      if (scrollToRendered(messageId)) return;
      const seq = ++revealSeqRef.current;
      const startChat = chatIdRef.current;
      const stale = () => seq !== revealSeqRef.current || chatIdRef.current !== startChat;
      const isLoaded = () => messagesRef.current.some((m) => m.id === messageId);
      const loading = toast.loading("Loading the message…");
      let ts: number | null = null;
      let stored = true;
      try {
        if (!isLoaded()) {
          try {
            const at = await getJSON<{ chatId: string; ts: number }>(
              `/api/wa/company/messages/${encodeURIComponent(startChat)}/${encodeURIComponent(messageId)}/locate`,
              { noStore: true }
            );
            if (stale()) return;
            if (at.chatId !== startChat) {
              if (openElsewhere) {
                openElsewhere(at.chatId, messageId);
                return;
              }
              stored = false;
            } else {
              ts = Number(at.ts) || null;
            }
          } catch {
            stored = false; // 404: the portal never stored it
          }
        }
        // Stops once it is loaded, the DB has nothing older, or the thread
        // reaches back past its time (stored, but not a row this thread shows).
        const pagedPast = () => ts != null && messagesRef.current.length > 0 && Number(messagesRef.current[0].ts) < ts;
        for (let page = 0; stored && page < REVEAL_MAX_PAGES; page++) {
          if (stale()) return;
          if (isLoaded() || dbExhaustedRef.current || pagedPast()) break;
          const oldestBefore = messagesRef.current[0]?.id;
          const added = await pageOlderFromDb(REVEAL_PAGE);
          if (added === 0) {
            await delay(300); // a scroll-triggered page was in flight (or the DB ran out): look again
            continue;
          }
          // Wait for the prepend to render, so the next page keys off the new oldest row.
          for (let i = 0; i < 40 && messagesRef.current[0]?.id === oldestBefore; i++) await delay(25);
        }
        if (stale()) return;
        const { promise: painted, resolve } = Promise.withResolvers<void>();
        requestAnimationFrame(() => resolve());
        await painted;
        if (stale() || scrollToRendered(messageId)) return;
        if (!stored) {
          toast("That message isn't saved in the portal", {
            description: "It was sent before this chat's history was synced, so there is nothing to open.",
          });
        } else if (isLoaded() || dbExhaustedRef.current || pagedPast()) {
          toast("That message can't be shown here");
        } else {
          toast("That message is too far back to open", {
            description: `It is more than ${(REVEAL_PAGE * REVEAL_MAX_PAGES).toLocaleString()} messages up.`,
          });
        }
      } finally {
        toast.dismiss(loading);
      }
    },
    [scrollToRendered, pageOlderFromDb]
  );

  useEffect(() => {
    if (jumpRef) jumpRef.current = (messageId) => void revealMessage(messageId);
    return () => {
      if (jumpRef) jumpRef.current = null;
      clearTimeout(flashTimer.current ?? undefined);
    };
  }, [jumpRef, revealMessage]);

  // Tap on a reply's quote. The original can live in another chat: a "Reply
  // privately" quotes a group message from the 1:1 chat. `quoted.chatId` names
  // that group on rows stored since it honoured contextInfo.remoteJid; older
  // rows carry this chat's id, so revealMessage asks the server where it is.
  const onOpenChatAtRef = useRef(onOpenChatAt);
  onOpenChatAtRef.current = onOpenChatAt;
  const jumpToQuoted = useCallback(
    (quoted: NonNullable<Message["quoted"]>) => {
      const id = quoted.id;
      if (!id) return;
      const openAt = onOpenChatAtRef.current;
      if (openAt && quoted.chatId && quoted.chatId !== chat.id) {
        openAt(quoted.chatId, id);
        return;
      }
      void revealMessage(id, openAt ? (c, m) => onOpenChatAtRef.current?.(c, m) : undefined);
    },
    [chat.id, revealMessage]
  );

  // Deep link to one message (`/whatsapp?chat=&msg=`, a ticket's "Open in
  // chat", a quote held by another chat). Waits for the first load (and the
  // panel's own follow-up refetch) so the initial snap-to-bottom doesn't undo
  // the jump, then reveals it like any other jump.
  const handledRef = useRef<string | null>(null);
  const onFocusHandledRef = useRef(onFocusHandled);
  onFocusHandledRef.current = onFocusHandled;
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (!focusMessageId) {
      handledRef.current = null; // the parent dropped the target: a new link to it may jump again
      return;
    }
    if (!hasMessages) return;
    const key = `${chat.id}:${focusMessageId}`;
    if (handledRef.current === key) return;
    let live = true;
    void (async () => {
      await delay(900);
      if (!live) return;
      handledRef.current = key;
      await revealMessage(focusMessageId);
      onFocusHandledRef.current?.();
    })();
    return () => {
      live = false;
    };
  }, [chat.id, focusMessageId, hasMessages, revealMessage]);

  /**
   * Insert an emoji at the CURRENT caret position rather than appending to the
   * end, and leave the caret directly after it so a run of picks reads in the
   * order they were clicked. Replaces any active selection, matching how typing
   * behaves. The picker stays open (WhatsApp parity).
   */
  function insertEmoji(emoji: string) {
    const ta = taRef.current;
    if (!ta) {
      setText((cur) => cur + emoji);
      return;
    }
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    setText((cur) => cur.slice(0, start) + emoji + cur.slice(end));
    // The caret must be restored AFTER React has painted the new value,
    // otherwise setting selectionStart here is overwritten by the re-render.
    const caret = start + emoji.length;
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }

  function clearUpload(id: string) {
    setUploads((cur) => {
      if (!(id in cur)) return cur;
      const next = { ...cur };
      delete next[id];
      return next;
    });
  }

  // X on the ring — abort the request; the catch below rolls the bubble away.
  function cancelUpload(id: string) {
    uploads[id]?.abort?.();
  }

  // Core single-file upload used by BOTH the audio picker send and the staged
  // send. Adds an optimistic bubble and posts to the existing /send/media route.
  // `caption` rides only where the caller wants it; `tsOffset` staggers the
  // optimistic timestamp so a batch of files keeps paste order (compareMessages
  // sorts by ts, then id). Never touches `sending` / `text` / the file input —
  // the caller owns those.
  async function uploadOneFile(
    original: File,
    caption: string,
    tsOffset = 0,
    reuseId?: string,
    mentions: CaptionMention[] = [],
    /** The message this file replies to (WhatsApp shows it quoted above). */
    reply: Message | null = null
  ): Promise<void> {
    // Trim see-through margins and paint leftover transparency white: WhatsApp
    // phones show transparent pixels as black (lib/image-prep.ts).
    const file = await prepareImageForSend(original);
    const tempId =
      reuseId ??
      `local-${Date.now()}-${tsOffset}-${Math.random()
        .toString(36)
        .slice(2, 7)}`;
    // Retry re-enters with the SAME id so the existing failed bubble flips back
    // to uploading in place instead of a second bubble appearing.
    pendingUploadsRef.current.set(tempId, { file, caption, mentions, reply });
    setUploads((cur) => ({ ...cur, [tempId]: { pct: 0, size: file.size } }));
    const mimeKind = (file.type || "").startsWith("image/")
      ? "image"
      : (file.type || "").startsWith("video/")
        ? "video"
        : (file.type || "").startsWith("audio/")
          ? "audio"
          : "document";
    const optimistic: Message = {
      id: tempId,
      chatId: chat.id,
      fromMe: true,
      ts: Date.now() + tsOffset,
      type: mimeKind,
      text: caption,
      filename: file.name,
      mimetype: file.type,
      status: 1,
      mediaDownloaded: false,
      senderRole: user?.role,
      senderId: user?.id,
      senderName: user?.displayName || user?.username,
      quoted: reply
        ? {
            id: reply.id,
            chatId: reply.chatId,
            sender: reply.sender || null,
            preview: replyPreview(reply),
            type: reply.type,
          }
        : null,
    };
    if (!reuseId) optimisticAdd(optimistic);
    else markPending(tempId);
    // Anti-ban pacing: /send/media is rate-capped (token bucket, 20 burst +
    // 5/s per user). On a 429 we honour Retry-After and retry the SAME file
    // instead of surfacing a failure, so a large multi-image paste paces
    // itself and every image still lands. Bounded so a wedged limiter gives up.
    const MAX_RATE_RETRIES = 8;
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = new FormData();
        fd.append("chatId", chat.id);
        fd.append("file", file);
        if (caption) fd.append("caption", caption);
        // Participants @-picked in the composer, so the caption's "@Name"
        // becomes a real WhatsApp mention (same contract as /send/text).
        if (caption && mentions.length) fd.append("mentions", JSON.stringify(mentions));
        if (reply) {
          fd.append(
            "quoted",
            JSON.stringify({ id: reply.id, chatId: reply.chatId, sender: reply.sender || null })
          );
        }
        const resp = (await postFormWithProgress(
          `/api/wa/company/send/media`,
          fd,
          (pct) =>
            setUploads((cur) =>
              cur[tempId] ? { ...cur, [tempId]: { ...cur[tempId], pct } } : cur
            ),
          (abort) =>
            setUploads((cur) =>
              cur[tempId] ? { ...cur, [tempId]: { ...cur[tempId], abort } } : cur
            )
        )) as { ok?: boolean; id?: string | null } | undefined;
        pendingUploadsRef.current.delete(tempId);
        clearUpload(tempId);
        if (resp?.id) reconcileId(tempId, resp.id);
        return;
      } catch (e) {
        const err = (typeof e === "object" && e !== null ? e : {}) as {
          status?: number;
          body?: { retryAfter?: number };
        };
        if (err.status === 429 && attempt < MAX_RATE_RETRIES) {
          const secs = err.body?.retryAfter ?? 1;
          const waitMs = Math.min(30_000, Math.max(500, (secs + 0.3) * 1000));
          setUploads((cur) =>
            cur[tempId] ? { ...cur, [tempId]: { ...cur[tempId], pct: 0 } } : cur
          );
          await delay(waitMs);
          continue;
        }
        // NEVER drop the bubble. The file stays in pendingUploadsRef so the
        // Retry affordance can re-run this exact upload; the old behaviour
        // (rollback + alert) discarded the attachment and the user had to
        // find the file again.
        clearUpload(tempId);
        // Deliberate cancel (X) — drop the bubble entirely rather than leaving
        // a failed row the user never wanted.
        if ((err as any).body?.error === "aborted") {
          pendingUploadsRef.current.delete(tempId);
          rollback(tempId);
          return;
        }
        markFailed(tempId);
        return;
      }
    }
  }

  // Audio picker single-file send (immediate, no preview, as on WhatsApp).
  async function sendFile(file: File) {
    if (!isAllowedFile(file)) {
      alert("That file could not be read.");
      if (fileRef.current) fileRef.current.value = "";
      if (docRef.current) docRef.current.value = "";
      if (audioRef.current) audioRef.current.value = "";
      return;
    }
    notifyTyping(false);
    setSending(true);
    const caption = text.trim();
    const mentions = captionMentions(caption);
    // Replying? The file goes out as the reply, as on WhatsApp.
    const reply = replyTo;
    setText("");
    setReplyTo(null);
    setMentionTracked([]);
    setMentionTok(null);
    try {
      await uploadOneFile(file, caption, 0, undefined, mentions, reply);
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = "";
      if (docRef.current) docRef.current.value = "";
      if (audioRef.current) audioRef.current.value = "";
    }
  }

  // Show another staged file large: store the composer text as the current
  // file's caption and load the chosen file's caption into the composer.
  function selectPasted(id: string) {
    const cur = activePasted;
    const next = pastedAttachments.find((a) => a.id === id);
    if (!cur || !next || cur.id === id) return;
    const typed = text;
    setPastedAttachments((list) =>
      list.map((a) => (a.id === cur.id ? { ...a, caption: typed } : a))
    );
    setActivePasteId(id);
    setText(next.caption);
    setMentionTok(null);
    taRef.current?.focus();
  }

  // Remove one staged file (per-thumbnail X button) by id; revoke its preview
  // URL. Removing the file shown large shows its neighbour and that file's
  // caption instead.
  function clearPastedAttachment(id: string) {
    const idx = pastedAttachments.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const removed = pastedAttachments[idx];
    if (removed.url) URL.revokeObjectURL(removed.url);
    const rest = pastedAttachments.filter((a) => a.id !== id);
    if (activePasted?.id === id && rest.length) {
      const next = rest[Math.min(idx, rest.length - 1)];
      setActivePasteId(next.id);
      setText(next.caption);
      setMentionTok(null);
    }
    setPastedAttachments(rest);
  }

  // Clear the whole staged batch (gallery close X); revoke every preview URL.
  function clearAllPastedAttachments() {
    setPastedAttachments((cur) => {
      for (const a of cur) if (a.url) URL.revokeObjectURL(a.url);
      return [];
    });
  }

  // Turn a picked / pasted file into a staged attachment appended to the list.
  // Reuses isAllowedFile so the same allow-list/limits as the paperclip apply;
  // screenshots arrive unnamed, so synthesize a unique filename. Returns true
  // when it staged something.
  function stagePastedFile(blob: File): boolean {
    const type = blob.type || "";
    const isImage = type.startsWith("image/");
    const isVideo = type.startsWith("video/");
    const id = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let file = blob;
    if (!file.name) {
      const ext = type === "application/pdf" ? "pdf" : type.split("/")[1] || "bin";
      file = new File([blob], `pasted-${id}.${ext}`, { type });
    }
    if (!isAllowedFile(file)) return false;
    setPastedAttachments((cur) => [
      ...cur,
      {
        id,
        file,
        url: isImage || isVideo ? URL.createObjectURL(file) : null,
        isImage,
        isVideo,
        caption: "",
      },
    ]);
    return true;
  }

  // Stage every file from a picker's change event (paperclip "Photos & videos",
  // "Document", the gallery's "+") and focus the composer for the caption.
  function stagePickedFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files) for (const f of Array.from(files)) stagePastedFile(f);
    e.target.value = "";
    taRef.current?.focus();
  }

  // Composer paste handler. Stages EVERY supported file on the clipboard (a
  // multi-image/-document paste stages them all) — same allow-list as the attach
  // button (images, PDF, docs, txt, csv, JSON). Never calls preventDefault, so
  // accompanying plain text still pastes into the textarea (preserve-text
  // requirement); a file item inserts nothing into a textarea by default, so
  // there's no duplicate content.
  function onComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "file") continue;
      const blob = it.getAsFile();
      if (blob) stagePastedFile(blob);
    }
  }

  // Send every staged file sequentially through the shared uploadOneFile path,
  // each with its own caption and tags; the reply rides on the first file, as
  // on WhatsApp. ts is staggered so the bubbles keep the gallery's order.
  // `sending` is managed once around the whole batch.
  async function sendStagedAttachments(
    items: { file: File; caption: string; mentions: CaptionMention[] }[],
    reply: Message | null
  ) {
    notifyTyping(false);
    setSending(true);
    try {
      for (let i = 0; i < items.length; i++) {
        await uploadOneFile(
          items[i].file,
          items[i].caption,
          i,
          undefined,
          items[i].mentions,
          i === 0 ? reply : null
        );
      }
    } finally {
      setSending(false);
    }
  }

  // Unified send for Enter / Send button. With staged files it routes through
  // uploadOneFile (the file shown large takes the composer text as its caption,
  // the others their stored captions); otherwise the existing sendText(). The
  // staged previews are cleared optimistically (mirrors how the text input
  // clears on send); uploadOneFile's own try/catch handles per-file failures.
  function sendComposer() {
    if (sending) return;
    const staged = pastedAttachments;
    if (staged.length) {
      const activeId = activePasted?.id;
      const items = staged.map((a) => {
        const caption = (a.id === activeId ? text : a.caption).trim();
        return { file: a.file, caption, mentions: captionMentions(caption) };
      });
      setPastedAttachments([]);
      setActivePasteId(null);
      for (const a of staged) if (a.url) URL.revokeObjectURL(a.url);
      setText("");
      setReplyTo(null);
      setMentionTracked([]);
      setMentionTok(null);
      sendStagedAttachments(items, replyTo);
      return;
    }
    sendText();
  }

  // Rewrite the draft via /api/ai/improve and put the result in the composer
  // silently (no success toast). Tracked @mentions go as `keep` so the backend masks
  // them; reconcileMentions at send time needs them verbatim.
  //   fix          — grammar only, keeps the agent's words.
  //   professional — polished rewrite in the style the agent picks from the list.
  async function runAi(mode: ImproveMode, styleIndex = 0) {
    setAiMenuOpen(false);
    const current = text;
    if (!current.trim() || improving || sending) return;
    const startedIn = chat.id;
    let base = current;
    let style: AiStyle | undefined;
    if (mode === "professional") {
      style = aiStyles[styleIndex];
      if (!style) return;
      if (proCurrent) base = proCurrent.base;
    }
    setImproving(mode);
    try {
      const keep = mentionTracked.map((m) => "@" + m.displayName);
      const r = await improveDraft(base, keep, mode, style?.id);
      // Chat switched or the agent kept typing: never overwrite newer text.
      if (chatIdRef.current !== startedIn) return;
      if (textRef.current !== current) {
        toast("You kept typing, so the suggestion was not applied.");
        return;
      }
      if (!r.changed && r.text === current) {
        // Still record the style so it shows as applied in the list.
        proRef.current = style ? { chatId: startedIn, base, styleIndex, result: current } : null;
        toast(style ? `${style.label}: no change needed.` : "Looks good already.");
        return;
      }
      proRef.current = style ? { chatId: startedIn, base, styleIndex, result: r.text } : null;
      setText(r.text);
      taRef.current?.focus();
    } catch (e: unknown) {
      // lib/api `handle()` throws an Error carrying `status` and the JSON `body`.
      const status = e && typeof e === "object" && "status" in e ? e.status : undefined;
      const body = e && typeof e === "object" && "body" in e ? e.body : undefined;
      const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
      toast(
        status === 429
          ? "Too many requests. Try again in a few seconds."
          : code === "ai_output_rejected"
            ? "The AI changed a number, link or mention, so your draft was kept."
            : code === "text_too_long"
              ? "This message is too long to improve."
              : "Couldn't improve the text. Your draft is unchanged."
      );
    } finally {
      setImproving(null);
    }
  }

  const displayName = prettyName(chat.name || chat.id);

  return (
    <MediaViewerProvider sessionId={sessionId} messages={messages}>
    <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-wa-chat">
      {!embedded && (
        <div className="h-[60px] px-4 flex items-center gap-3 border-b border-wa-divider bg-wa-header light:bg-wa-panel">
          <Avatar
            src={chat.avatarUrl}
            alt={displayName}
            initials={initials(displayName)}
            isGroup={chat.isGroup}
            size={40}
          />
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-[15px] text-wa-text truncate">{displayName}</div>
            {/* See WhatsAppWidget header — same subtitle hide for personal chats. */}
            {chat.isGroup && (
              <div className="text-[12px] text-wa-text-muted truncate">
                group
              </div>
            )}
          </div>
          {heldByOther && lock && (
            <button
              type="button"
              onClick={takeOverLock}
              title={`Open with ${lock.userName || "another agent"} — click to take over`}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full bg-status-warning/15 border border-status-warning/40 text-status-warning text-[11px] font-semibold hover:bg-status-warning/25 transition-colors max-w-[180px]"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-status-warning animate-pulse shrink-0" />
              <span className="truncate">Handling: {lock.userName || `User ${lock.userId}`}</span>
            </button>
          )}
          {lockMine && (
            <span
              title="You are currently handling this chat"
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full bg-status-online/15 border border-status-online/40 text-status-online text-[11px] font-semibold"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-status-online shrink-0" />
              You
            </span>
          )}
          <div className="flex items-center gap-1">
            <button
              className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
              title="search"
              aria-label="search in chat"
            >
              <Search size={18} />
            </button>
            {user?.role === "admin" && (
              <button
                type="button"
                onClick={reloadAvatars}
                disabled={avatarReloading}
                aria-busy={avatarReloading}
                title="Reload Avatars"
                aria-label="Reload Avatars"
                className="min-w-11 min-h-11 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <RefreshCw size={18} className={clsx(avatarReloading && "animate-spin")} />
              </button>
            )}
            <ChatHeaderMenu chat={chat} />
          </div>
        </div>
      )}

      {/*
        Positioning context for the jump-to-latest pill. The pill must anchor
        to the MESSAGE AREA, not the panel, or it would float over the
        composer as the textarea grows. The paste-gallery `hidden` lives on
        this wrapper (not the scroller) so the whole region still collapses
        out of the flex column when a staged gallery replaces it.
      */}
      <div
        className={clsx(
          "relative flex-1 min-w-0 min-h-0 flex flex-col",
          pastedAttachments.length > 0 && "hidden"
        )}
      >
      <PinnedBanner
        pins={pins}
        isGroup={!!chat.isGroup}
        onJump={(id) => void revealMessage(id)}
        onUnpin={canWrite ? (id) => void unpin(id) : undefined}
      />
      <div
        ref={scrollRef}
        onScroll={onScroll}
        // Tight side padding on mobile so a 360px viewport gives bubbles
        // room to breathe. Desktop keeps the WhatsApp-Web-style 8% gutter.
        className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-2 sm:px-4 md:px-[8%] py-4 wa-chat-bg overscroll-contain wa-msg-scroll"
      >
        {messages.length > 0 && hasMoreHistory && (
          <div className="flex justify-center pb-3">
            <button
              onClick={loadEarlier}
              disabled={loadingHistory}
              aria-busy={loadingHistory}
              className="text-xs px-3 py-1.5 rounded-full bg-wa-header text-wa-text-muted hover:bg-wa-out hover:text-wa-text disabled:opacity-50 transition-colors"
            >
              {loadingHistory ? "Loading…" : "Load earlier messages"}
            </button>
          </div>
        )}
        {messages.length === 0 &&
          (messagesReady ? (
            <div className="h-full flex items-center justify-center text-wa-text-muted text-sm">
              No messages yet
            </div>
          ) : (
            <MessageListSkeleton />
          ))}
        <div className="space-y-1">
          {messages
            .filter((m) => {
              // Phase 3C — hide rows the user has delete-for-me'd. Keep
              // delete-for-everyone rows because we render them as
              // "This message was deleted" placeholders.
              if (Array.isArray(m.deletedForUserIds) && user?.id != null) {
                if (m.deletedForUserIds.includes(user.id)) return false;
              }
              // Album parent stub. Baileys persists "[album × N]" as a text
              // row alongside the N child media rows that arrive separately.
              // The children render as real image/video bubbles on their own,
              // so the parent stub adds nothing visible — drop it from the
              // panel. Match the exact strings sessionManager._normalize
              // writes (see backend/src/whatsapp/sessionManager.js).
              if (m.type === "text" && m.text) {
                if (m.text === "[album]" || /^\[album × \d+\]$/.test(m.text)) {
                  return false;
                }
              }
              return true;
            })
            .map((m, i, arr) => {
            const prev = arr[i - 1];
            // Album grouping — a run of consecutive captionless image/video
            // messages from the same sender collapses into one WhatsApp-style
            // grid rendered at the run's lead; later members are skipped here
            // (the lead's AlbumBubble draws them).
            const albumRun = getAlbumRun(arr, i);
            if (albumRun && albumRun[0].id !== m.id) return null;
            const showDate = shouldShowDateSeparator(m, prev);
            // WhatsApp groups consecutive messages by AUTHOR: only the first
            // of a run gets the tail, the group sender's name and avatar.
            // Incoming runs key on the participant, outgoing ones on the
            // portal user who sent them (both undefined = phone sends). A day
            // pill or a "pinned a message" notice ends the run.
            const isFirstUnread =
              !m.fromMe &&
              firstUnreadAnchor > 0 &&
              m.ts > firstUnreadAnchor &&
              (!prev || prev.ts <= firstUnreadAnchor);
            const grouped =
              !!prev &&
              !showDate &&
              !isFirstUnread &&
              !(prev.type === "text" && prev.text === "[pinned a message]") &&
              prev.fromMe === m.fromMe &&
              (m.fromMe ? prev.senderId === m.senderId : prev.sender === m.sender);
            // WhatsApp's "X pinned a message" line: a centred notice, not a
            // bubble (the backend stores the pin envelope as this marker).
            if (m.type === "text" && m.text === "[pinned a message]") {
              const who = m.fromMe ? "You" : m.pushName || m.senderName || "Someone";
              return (
                <Fragment key={m.id}>
                  {showDate && <DateSeparator label={formatDateSeparator(m.ts)} />}
                  <div data-msg-id={m.id} className="flex justify-center my-2">
                    <div className="px-3 py-1.5 rounded-lg bg-wa-panel/80 light:bg-wa-panel shadow-[var(--wa-bubble-shadow)] text-[12.5px] text-wa-text-muted">
                      {who} pinned a message
                    </div>
                  </div>
                </Fragment>
              );
            }
            return (
              <Fragment key={m.id}>
                {showDate && <DateSeparator label={formatDateSeparator(m.ts)} />}
                {isFirstUnread && <FirstUnreadSeparator />}
                {/* Anchor + flash target for search jumps. A wrapper rather
                    than an attribute on Bubble/AlbumBubble so both render
                    paths get it without either component learning about
                    search. */}
                <div
                  data-msg-id={m.id}
                  // An album draws its other members inside this one wrapper.
                  data-album-ids={albumRun ? albumRun.map((x) => x.id).join(" ") : undefined}
                  // key changes with the nonce, so React remounts this wrapper
                  // and the animation restarts from 0% on every jump.
                  key={flash?.id === m.id ? `flash-${flash.nonce}` : undefined}
                  className={clsx(
                    "rounded-lg",
                    flash?.id === m.id &&
                      "animate-[wa-jump-flash_1600ms_ease-out]"
                  )}
                >
                {albumRun ? (
                  <AlbumBubble
                    items={albumRun}
                    me={m.fromMe}
                    grouped={grouped}
                    sessionId={sessionId}
                    indent={!m.fromMe && !!chat.isGroup}
                  />
                ) : (
                <Bubble
                  sessionId={sessionId}
                  m={m}
                  isGroup={!!chat.isGroup}
                  grouped={grouped}
                  myUserId={user?.id ?? null}
                  isAdmin={user?.role === "admin"}
                  teamNames={teamNameSet}
                  memberByDigits={memberByDigits}
                  senderNameByDigits={senderNameByDigits}
                  onOpenContact={onOpenContact}
                  authorNameById={authorNameById}
                  onReply={() => startReply(m)}
                  onReact={(emoji) =>
                    postJSON(
                      `/api/wa/company/messages/${encodeURIComponent(chat.id)}/${encodeURIComponent(m.id)}/react`,
                      { emoji }
                    ).catch((e: any) => alert("react failed: " + e?.message))
                  }
                  onDelete={(scope) =>
                    fetch(
                      `/api/wa/company/messages/${encodeURIComponent(chat.id)}/${encodeURIComponent(m.id)}`,
                      {
                        method: "DELETE",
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
                        body: JSON.stringify({ scope }),
                      }
                    ).catch(() => {})
                  }
                  onUndoDelete={() =>
                    postJSON(
                      `/api/wa/company/messages/${encodeURIComponent(chat.id)}/${encodeURIComponent(m.id)}/undo-delete`,
                      {}
                    ).catch((e: any) =>
                      alert("undo failed: " + (e?.message || ""))
                    )
                  }
                  onForward={() => setForwardTarget(m)}
                  onRetry={() => retryMessage(m)}
                  onJumpToQuoted={jumpToQuoted}
                  upload={uploads[m.id]}
                  onCancelUpload={() => cancelUpload(m.id)}
                  onEdit={
                    m.fromMe && m.type === "text" && !m.deletedForEveryoneAt && m.senderId != null && m.senderId === user?.id && Date.now() - m.ts < 15 * 60 * 1000
                      ? () => setEditTarget(m)
                      : undefined
                  }
                  onInfo={
                    m.fromMe && !m.id.startsWith("local-") && !m.deletedForEveryoneAt && !m.failed
                      ? () => setInfoTargetId(m.id)
                      : undefined
                  }
                  onOpenTicket={
                    canTicket && !m.fromMe && !m.id.startsWith("local-") && !m.deletedForEveryoneAt
                      ? () => void openTicketFor(m)
                      : undefined
                  }
                  onAttachTicket={
                    ((canTicket && !m.fromMe) || (canTeamAttach && !m.failed)) &&
                    !m.id.startsWith("local-") &&
                    !m.deletedForEveryoneAt
                      ? () => setAttachTarget(m)
                      : undefined
                  }
                  pinned={pinnedIds.has(m.id)}
                  starred={starredIds.has(m.id)}
                  onPin={
                    canWrite && !m.id.startsWith("local-") && !m.deletedForEveryoneAt && !m.failed
                      ? () => (pinnedIds.has(m.id) ? void unpin(m.id) : setPinTarget(m))
                      : undefined
                  }
                  onStar={
                    !m.id.startsWith("local-") && !m.failed
                      ? () =>
                          toggleStar(m.id, !starredIds.has(m.id)).catch((e) =>
                            toast.error(apiFailure(e, "Couldn't star the message.").message)
                          )
                      : undefined
                  }
                />
                )}
                </div>
              </Fragment>
            );
          })}
          <WaTypingBubble
            entries={waTyping[chat.id]}
            isGroup={!!chat.isGroup}
            memberByDigits={memberByDigits}
            senderNameByDigits={senderNameByDigits}
            chatName={chat.name || null}
          />
        </div>
      </div>

        {showJump && (
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label={
              unseenCount > 0
                ? `Jump to latest — ${unseenCount} new message${unseenCount === 1 ? "" : "s"}`
                : "Jump to latest message"
            }
            title="Jump to latest"
            className={clsx(
              // Sits clear of the 12px scrollbar and above the composer.
              "absolute right-4 bottom-4 z-20 h-11 min-w-[44px] px-1",
              "rounded-full bg-wa-panel border border-wa-divider shadow-lg",
              "flex items-center justify-center text-wa-text-muted",
              "hover:text-wa-text hover:bg-wa-hover transition-colors",
              "animate-[wa-menu-in_120ms_ease-out]"
            )}
          >
            <ChevronDown size={20} />
            {unseenCount > 0 && (
              <span
                className="absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1.5 rounded-full bg-status-online text-white text-[11px] font-bold flex items-center justify-center"
              >
                {unseenCount > 99 ? "99+" : unseenCount}
              </span>
            )}
          </button>
        )}
      </div>

      {staging && (() => {
        const active = activePasted ?? pastedAttachments[0];
        return (
          <div className="flex-1 min-h-0 flex flex-col bg-wa-chat wa-chat-bg">
            <div className="flex items-center gap-2 px-4 py-2 border-b border-wa-divider bg-wa-header">
              <button
                type="button"
                onClick={clearAllPastedAttachments}
                className="min-w-9 min-h-9 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
                aria-label="cancel"
                title="cancel"
              >
                <X size={20} />
              </button>
              <span className="flex-1 min-w-0 text-center text-[14px] text-wa-text truncate">
                {active.file.name}
              </span>
              <span className="w-9 shrink-0" />
            </div>
            <div className="flex-1 min-h-0 flex items-center justify-center p-4">
              {active.isImage && active.url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={active.url}
                  alt={active.file.name}
                  className="max-h-full max-w-full object-contain rounded-lg"
                />
              ) : active.isVideo && active.url ? (
                <video
                  key={active.id}
                  src={active.url}
                  controls
                  className="max-h-full max-w-full rounded-lg"
                />
              ) : (
                <div className="flex flex-col items-center gap-3 text-wa-text-muted">
                  <FileText size={72} />
                  <div className="text-sm text-wa-text max-w-[70%] truncate">
                    {active.file.name}
                  </div>
                  <div className="text-xs">
                    {pastedKindLabel(active.file, active.isImage)}
                    {active.file.size
                      ? ` · ${formatBytes(active.file.size)}`
                      : ""}
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {!staging && <TypingIndicatorRow users={typingUsers} />}

      {/*
        Sticky composer. Sits at the bottom of the chat-thread flex column;
        `min-h-[3.5rem]` + flexbox keeps the row stable as the textarea
        grows. The bottom padding uses `env(safe-area-inset-bottom)` so on
        iPhones with a home indicator the row sits above the bar instead
        of behind it. On Android / desktop the env value is 0 and the
        normal 0.625rem (≈py-2.5) padding applies.

        Inputs/buttons are sized for touch:
          * icon buttons → min 44×44 (iOS HIG / WCAG 2.5.5)
          * textarea on mobile → 16px font-size (set globally in
            globals.css) so iOS doesn't auto-zoom on focus.
      */}
      {cannedMatch.length > 0 && (
        <div className="wa-chat-bg px-2 sm:px-4 pt-2">
          <div className="bg-wa-emoji-panel rounded-2xl shadow-xl max-h-48 overflow-y-auto p-1.5">
            {cannedMatch.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => applyCanned(c)}
                className="w-full text-left px-3 py-2 rounded-lg hover:bg-wa-emoji-line transition-colors"
              >
                <div className="text-[12px] font-mono text-text-accent">
                  /{c.shortcut}
                </div>
                <div className="text-[13px] text-wa-text-muted truncate">
                  {c.body.length > 100 ? c.body.slice(0, 100) + "…" : c.body}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
      {/* WhatsApp Web composer: the bar shows the wallpaper and holds one
          rounded box with attach, emoji, the text box, AI and mic/send. A
          reply's quote sits INSIDE that box, above the text line, as in
          WhatsApp: the person's name (no "Replying to"), their message, and
          the X at the quote's right edge. */}
      <div
        className={clsx(
          "wa-chat-bg flex items-end px-2 sm:px-4 pt-1.5",
          staging ? "justify-center pb-2" : "pb-[max(env(safe-area-inset-bottom),0.625rem)]"
        )}
      >
        <div
          className={clsx(
            "relative flex-1 min-w-0 flex flex-col bg-wa-composer shadow-[var(--wa-bubble-shadow)] p-1",
            replyTo ? "rounded-[20px]" : "rounded-[26px]",
            staging && "max-w-2xl"
          )}
        >
        {replyTo && (
          <div
            className="mx-1 mt-1 mb-0.5 flex items-center rounded-lg bg-wa-hover light:bg-[var(--wa-quote-bg)] border-l-4 border-status-online light:border-[var(--wa-sender)]"
            style={{ "--wa-sender": senderColorVar(replyTo.sender) } as React.CSSProperties}
          >
            <div className="flex-1 min-w-0 pl-2.5 pr-2 py-1.5">
              <div className="text-[13px] font-semibold text-status-online light:text-[var(--wa-sender)] truncate">
                {replyTo.fromMe ? "You" : replyTo.senderName || replyTo.pushName || replyTo.sender || "Contact"}
              </div>
              <div className="text-[14px] text-wa-text-muted truncate">
                {replyPreview(replyTo)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setReplyTo(null)}
              className="w-9 h-9 mr-1.5 shrink-0 inline-flex items-center justify-center rounded-full text-wa-text-muted hover:text-wa-text hover:bg-wa-emoji-line"
              aria-label="cancel reply"
              title="cancel reply"
            >
              <X size={20} />
            </button>
          </div>
        )}
        <div className="flex items-end gap-0.5">
        {/* The media preview's caption box has no attach menu (its "+" tile
            adds files), as on WhatsApp. */}
        {!staging && (
        <div className="relative shrink-0">
          <button
            onClick={() => setAttachMenuOpen((v) => !v)}
            className={clsx(
              "min-w-11 min-h-11 inline-flex items-center justify-center rounded-full transition-colors",
              attachMenuOpen
                ? "bg-wa-hover text-wa-text"
                : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
            )}
            title="attach"
            aria-label="attach"
            type="button"
          >
            <Paperclip size={22} />
          </button>
          {attachMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-30"
                onClick={() => setAttachMenuOpen(false)}
              />
              <div className="absolute z-40 bottom-full mb-3 left-0 min-w-[200px] origin-bottom-left animate-[wa-menu-in_120ms_ease-out] rounded-2xl bg-wa-emoji-panel p-1.5 shadow-xl">
                <button
                  type="button"
                  onClick={() => {
                    setAttachMenuOpen(false);
                    docRef.current?.click();
                  }}
                  className="w-full h-10 px-3 rounded-lg flex items-center gap-3 text-left text-[14.5px] text-wa-text hover:bg-wa-emoji-line transition-colors"
                >
                  <FileText size={20} className="text-[var(--wa-attach-doc)] shrink-0" /> Document
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAttachMenuOpen(false);
                    fileRef.current?.click();
                  }}
                  className="w-full h-10 px-3 rounded-lg flex items-center gap-3 text-left text-[14.5px] text-wa-text hover:bg-wa-emoji-line transition-colors"
                >
                  <ImageIcon size={20} className="text-[var(--wa-attach-media)] shrink-0" /> Photos &amp; videos
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAttachMenuOpen(false);
                    audioRef.current?.click();
                  }}
                  className="w-full h-10 px-3 rounded-lg flex items-center gap-3 text-left text-[14.5px] text-wa-text hover:bg-wa-emoji-line transition-colors"
                >
                  <Music size={20} className="text-[var(--wa-attach-audio)] shrink-0" /> Audio
                </button>
              </div>
            </>
          )}
        </div>
        )}
        <div className="relative shrink-0">
          {emojiOpen && (
            <EmojiPicker
              onPick={insertEmoji}
              onClose={() => setEmojiOpen(false)}
            />
          )}
          <button
            onClick={() => setEmojiOpen((v) => !v)}
            className={clsx(
              "min-w-11 min-h-11 inline-flex items-center justify-center rounded-full transition-colors",
              emojiOpen
                ? "bg-wa-hover text-wa-text"
                : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
            )}
            title="emoji"
            aria-label="emoji"
            type="button"
          >
            <Smile size={22} />
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          accept={ACCEPT_MEDIA}
          onChange={stagePickedFiles}
        />
        <input
          ref={docRef}
          type="file"
          multiple
          className="hidden"
          accept={ACCEPT_DOCS}
          onChange={stagePickedFiles}
        />
        <input
          ref={audioRef}
          type="file"
          className="hidden"
          accept={ACCEPT_AUDIO}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) sendFile(f);
          }}
        />
        <input
          ref={pasteAddRef}
          type="file"
          multiple
          className="hidden"
          accept={ACCEPT_FILES}
          onChange={stagePickedFiles}
        />
        {recState === "recording" || recState === "uploading" ? (
          // WhatsApp-style recording strip — replaces text input + send while
          // capturing audio. Pulsing red dot + MM:SS timer + cancel (discard)
          // + send (stop & upload). Text input intentionally hidden so the
          // user can't type-then-send while a recording is in flight.
          <div className="flex-1 min-w-0 flex items-center gap-2 sm:gap-3 px-2 min-h-11">
            <span
              className={clsx(
                "w-2.5 h-2.5 rounded-full bg-status-error shrink-0",
                recState === "recording" && "animate-pulse"
              )}
              aria-hidden
            />
            <span className="text-[14px] tabular-nums text-wa-text font-medium">
              {recState === "uploading"
                ? "Uploading…"
                : `${String(Math.floor(recElapsedSec / 60)).padStart(2, "0")}:${String(recElapsedSec % 60).padStart(2, "0")}`}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              onClick={cancelRecording}
              disabled={recState === "uploading"}
              className="w-11 h-11 shrink-0 rounded-full text-red-500 hover:bg-status-error/15 inline-flex items-center justify-center disabled:opacity-40"
              title="Discard recording"
              aria-label="discard recording"
            >
              <Trash2 size={20} />
            </button>
          </div>
        ) : (
          // Wraps the textarea + a mention-highlight overlay; the overlay
          // shows through the transparent-text textarea, which keeps its
          // exact value/onChange/send contract. The visible chrome is the
          // composer pill around it. globals.css rings every focused textarea
          // with a hard-cornered box-shadow, so the textarea cancels it
          // (`focus-visible:shadow-none`); like WhatsApp, the caret is the
          // focus cue.
          <div className="relative flex-1 min-w-0">
            <MentionInputOverlay
              ref={overlayRef}
              text={text}
              mentions={mentionTracked}
              className={clsx("absolute inset-0 z-0", COMPOSER_TYPO)}
            />
            <textarea
              ref={taRef}
              value={text}
              onPaste={onComposerPaste}
              onChange={(e) => {
                const next = e.target.value;
                setText(next);
                // Emit typing only when there's actual content. Clearing the
                // box (or never typing more than whitespace) sends false so
                // other agents don't see a phantom typing indicator.
                notifyTyping(next.trim().length > 0);
                syncMention(e.target);
              }}
              onBlur={() => {
                notifyTyping(false);
                setMentionTok(null);
              }}
              onClick={(e) => syncMention(e.currentTarget)}
              onKeyUp={(e) => {
                // Caret moved without an edit — re-evaluate the @token, but
                // don't fight the open-dropdown navigation keys.
                if (
                  mentionOpen &&
                  ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)
                )
                  return;
                syncMention(e.currentTarget);
              }}
              onScroll={(e) => {
                // Keep the highlight backdrop locked to the textarea's scroll.
                if (overlayRef.current)
                  overlayRef.current.scrollTop = e.currentTarget.scrollTop;
              }}
              onKeyDown={(e) => {
                // Mention dropdown takes keyboard priority (before the native
                // gate + Enter-to-send) so Enter/Tab pick a member instead of
                // sending or inserting a newline. When the dropdown is closed,
                // the original behaviour runs untouched.
                if (mentionOpen) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIndex((i) => (i + 1) % mentionCandidates.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex(
                      (i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length
                    );
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const pick = mentionCandidates[mentionIndex];
                    if (pick) selectMention(pick);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setMentionTok(null);
                    return;
                  }
                }
                // Native Android shell (Capacitor): Enter must insert a newline,
                // never send — WhatsApp-style multi-line composing; the Send
                // button is the only way to send. Letting the event fall through
                // keeps the textarea's default newline behaviour. Web/PWA is
                // unchanged: Enter sends, Shift+Enter newlines.
                if (isNativeApp()) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendComposer();
                }
              }}
              rows={1}
              placeholder={pastedAttachments.length ? "Add a caption" : "Type a message"}
              aria-label="message"
              role="textbox"
              aria-autocomplete="list"
              aria-expanded={mentionOpen}
              aria-controls={mentionOpen ? COMPOSER_MENTION_LISTBOX : undefined}
              aria-activedescendant={
                mentionOpen && mentionCandidates[mentionIndex]
                  ? `${COMPOSER_MENTION_LISTBOX}-opt-${mentionCandidates[mentionIndex].key}`
                  : undefined
              }
              // Text is transparent so the highlight overlay shows through; the
              // caret stays visible via caret-wa-text. globals.css forces 16px
              // on small viewports so iOS doesn't auto-zoom; `md:text-[15px]`
              // restores compact desktop density. min-h-11 keeps the resting
              // height aligned with the icon-button row.
              className={clsx(
                "relative z-[1] w-full resize-none bg-transparent outline-none focus-visible:shadow-none text-transparent caret-wa-text placeholder:text-wa-text-muted min-h-11 max-h-[120px]",
                COMPOSER_TYPO
              )}
            />
            <MentionDropdown
              listboxId={COMPOSER_MENTION_LISTBOX}
              candidates={mentionCandidates}
              activeIndex={mentionIndex}
              onSelect={selectMention}
              onHover={setMentionIndex}
            />
          </div>
        )}
        {/* Phase 3A — mic button replaces send when no text. Click toggles
            recording; while recording, click sends (stop & upload). */}
        {(recState === "recording" || recState === "uploading" || (text.trim().length === 0 && pastedAttachments.length === 0)) ? (
          <button
            onClick={toggleRecording}
            disabled={recState === "uploading"}
            className={clsx(
              "w-11 h-11 shrink-0 rounded-full flex items-center justify-center transition-colors disabled:opacity-40",
              recState === "recording"
                ? "bg-status-error text-text-primary animate-pulse"
                : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
            )}
            title={
              recState === "recording"
                ? `Stop & send (${recElapsedSec}s)`
                : recState === "uploading"
                  ? "Uploading…"
                  : "Record voice message"
            }
            aria-label="voice message"
            type="button"
          >
            {recState === "recording" ? <Send size={18} /> : <Mic size={22} />}
          </button>
        ) : null}
        {aiEnabled && recState === "idle" && text.trim().length > 0 && cannedMatch.length === 0 && (
          <div className="relative shrink-0">
            <button
              onClick={() => setAiMenuOpen((v) => !v)}
              disabled={!!improving || sending}
              className={clsx(
                "min-w-11 min-h-11 inline-flex items-center justify-center rounded-full transition-colors disabled:opacity-40",
                aiMenuOpen
                  ? "bg-wa-hover text-wa-text"
                  : "text-wa-text-muted hover:text-wa-text hover:bg-wa-hover"
              )}
              title="AI writing help"
              aria-label="AI writing help"
              aria-haspopup="menu"
              aria-expanded={aiMenuOpen}
              aria-busy={!!improving}
              type="button"
            >
              {improving ? <Loader2 size={20} className="animate-spin" /> : <Sparkles size={20} />}
            </button>
            {aiMenuOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setAiMenuOpen(false)} />
                {/* WhatsApp Web menu look: its popover surface (wa-emoji-panel),
                    16px card, inset rounded rows, grey icons, green selection. */}
                <div
                  role="menu"
                  aria-label="AI writing help"
                  className="absolute z-40 bottom-full mb-3 right-0 min-w-[200px] origin-bottom-right animate-[wa-menu-in_120ms_ease-out] rounded-2xl bg-wa-emoji-panel p-1.5 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAi("fix")}
                    className="w-full h-10 px-3 rounded-lg flex items-center gap-3 text-left text-[14.5px] text-wa-text hover:bg-wa-emoji-line transition-colors touch-manipulation"
                  >
                    <SpellCheck size={20} strokeWidth={1.75} className="text-wa-text-muted shrink-0" />
                    Fix
                  </button>
                  {aiStyles.length > 0 && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        aria-haspopup="menu"
                        aria-expanded={aiProOpen}
                        onClick={() => setAiProOpen((v) => !v)}
                        className={clsx(
                          "w-full h-10 px-3 rounded-lg flex items-center gap-3 text-left text-[14.5px] text-wa-text hover:bg-wa-emoji-line transition-colors touch-manipulation",
                          aiProOpen && "bg-wa-emoji-line"
                        )}
                      >
                        <Briefcase size={20} strokeWidth={1.75} className="text-wa-text-muted shrink-0" />
                        <span className="flex-1 whitespace-nowrap">Professional</span>
                        <ChevronDown
                          size={18}
                          className={clsx("text-wa-text-muted shrink-0 transition-transform duration-150", aiProOpen && "rotate-180")}
                        />
                      </button>
                      {aiProOpen && (
                        <div role="menu" aria-label="Professional styles" className="pt-0.5">
                          {aiStyles.map((s, i) => {
                            const applied = proCurrent?.styleIndex === i;
                            return (
                              <button
                                key={s.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={applied}
                                onClick={() => runAi("professional", i)}
                                className={clsx(
                                  "w-full h-9 pl-11 pr-3 rounded-lg flex items-center gap-3 text-left text-[14px] hover:bg-wa-emoji-line hover:text-wa-text transition-colors touch-manipulation",
                                  applied ? "text-wa-text" : "text-wa-text-muted"
                                )}
                              >
                                <span className="flex-1 whitespace-nowrap">{s.label}</span>
                                {applied && <Check size={18} className="text-[var(--wa-primary)] shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {recState === "idle" && !staging && text.trim().length > 0 && (
        <button
          onClick={sendComposer}
          disabled={sending || !text.trim()}
          // `--wa-primary` resolves to WhatsApp green (#00A884) in light
          // mode and the same deep teal in dark, so the send affordance
          // reads as a real CTA in both themes. `--wa-primary-fg` is
          // always white for guaranteed contrast on the green disc.
          className="w-11 h-11 shrink-0 rounded-full bg-[var(--wa-primary)] text-[var(--wa-primary-fg)] flex items-center justify-center hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
          title="send"
          aria-label="send message"
          type="button"
        >
          <Send size={18} />
        </button>
        )}
        </div>
        </div>
      </div>
      {staging && (
        // Media preview footer, as on WhatsApp Web: the staged files' thumbnails
        // (tap to show one large and edit its caption, × to drop it), the "+"
        // tile, and the green send button with the file count.
        <div className="flex items-center gap-3 px-4 pt-2 pb-[max(env(safe-area-inset-bottom),0.75rem)] border-t border-wa-divider bg-wa-header">
          <div className="flex-1 min-w-0 flex items-center justify-center gap-2 overflow-x-auto pt-1.5">
            {pastedAttachments.map((att) => (
              <div key={att.id} className="group/thumb relative shrink-0">
                <button
                  type="button"
                  onClick={() => selectPasted(att.id)}
                  className={clsx(
                    "block h-14 w-14 rounded-md overflow-hidden border-2",
                    att.id === activePasted?.id
                      ? "border-[var(--wa-primary)]"
                      : "border-transparent"
                  )}
                  title={att.caption && att.id !== activePasted?.id ? att.caption : att.file.name}
                  aria-label={`show ${att.file.name}`}
                  aria-pressed={att.id === activePasted?.id}
                >
                  {att.isImage && att.url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={att.url}
                      alt={att.file.name}
                      className="h-full w-full object-cover"
                    />
                  ) : att.isVideo && att.url ? (
                    <video
                      src={att.url}
                      muted
                      preload="metadata"
                      className="h-full w-full object-cover pointer-events-none"
                    />
                  ) : (
                    <div className="h-full w-full bg-wa-panel flex items-center justify-center">
                      <FileText size={20} className="text-wa-text-muted" />
                    </div>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => clearPastedAttachment(att.id)}
                  className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-wa-panel border border-wa-divider text-wa-text-muted hover:text-wa-text flex items-center justify-center text-xs leading-none transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/thumb:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100"
                  aria-label={`remove ${att.file.name}`}
                  title="remove"
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() => pasteAddRef.current?.click()}
              className="shrink-0 h-14 w-14 rounded-md border-2 border-dashed border-wa-divider text-wa-text-muted hover:text-wa-text hover:border-wa-out flex items-center justify-center"
              aria-label="add more"
              title="add more"
            >
              <Plus size={22} />
            </button>
          </div>
          <button
            onClick={sendComposer}
            disabled={sending}
            className="relative w-14 h-14 shrink-0 rounded-full bg-[var(--wa-primary)] text-[var(--wa-primary-fg)] flex items-center justify-center hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
            title="send"
            aria-label={`send ${pastedAttachments.length} ${pastedAttachments.length === 1 ? "file" : "files"}`}
            type="button"
          >
            <Send size={22} />
            <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-[var(--wa-primary-fg)] text-[var(--wa-primary)] text-[11px] font-semibold leading-5 text-center shadow">
              {pastedAttachments.length}
            </span>
          </button>
        </div>
      )}
      {forwardTarget && (
        <ForwardModal
          source={forwardTarget}
          excludeChatId={chat.id}
          onClose={() => setForwardTarget(null)}
        />
      )}
      {attachTarget && (
        <AttachTicketDialog
          chatId={chat.id}
          message={{
            id: attachTarget.id,
            text: attachTarget.text || attachTarget.preview || "",
            senderName: attachTarget.senderName || attachTarget.pushName || null,
            mentions: attachTarget.mentions,
          }}
          onClose={() => setAttachTarget(null)}
          onAttached={(out, reopened) => {
            setAttachTarget(null);
            toast.success(reopened ? `Added to ${out.ticket.key} and reopened it.` : `Added to ${out.ticket.key}.`, {
              action: { label: "View", onClick: () => window.location.assign("/tickets") },
            });
          }}
        />
      )}
      {editTarget && (
        <EditModal source={editTarget} onClose={() => setEditTarget(null)} />
      )}
      {pinTarget && (
        <PinDurationDialog
          busy={pinBusy}
          onCancel={() => setPinTarget(null)}
          onConfirm={(secs) => void confirmPin(secs)}
        />
      )}
      {infoTarget && (
        <MessageInfoDialog
          chatId={chat.id}
          isGroup={!!chat.isGroup}
          message={infoTarget}
          // Same renderer as the bubble: formatting, links and @mention names.
          formatText={(t) => (
            <MessageBodyText
              text={t}
              mentions={infoTarget.mentions}
              teamNames={teamNameSet}
              memberByDigits={memberByDigits}
            />
          )}
          onClose={() => setInfoTargetId(null)}
        />
      )}
      {contactModalOpen && (
        <ContactShareModal
          chatId={chat.id}
          onClose={() => setContactModalOpen(false)}
        />
      )}
      {locationModalOpen && (
        <LocationShareModal
          chatId={chat.id}
          onClose={() => setLocationModalOpen(false)}
        />
      )}
    </div>
    </MediaViewerProvider>
  );
}

// Bubble-shaped placeholders shown while a chat's messages load for the first
// time, so opening a chat never flashes "No messages yet".
const SKELETON_BUBBLES: Array<{ me: boolean; w: string; h: string }> = [
  { me: false, w: "w-[46%]", h: "h-10" },
  { me: false, w: "w-[30%]", h: "h-8" },
  { me: true, w: "w-[40%]", h: "h-10" },
  { me: false, w: "w-[56%]", h: "h-14" },
  { me: true, w: "w-[28%]", h: "h-8" },
  { me: true, w: "w-[50%]", h: "h-12" },
  { me: false, w: "w-[36%]", h: "h-8" },
];
function MessageListSkeleton() {
  return (
    <div className="space-y-2 pt-2" aria-busy="true" aria-label="Loading messages">
      {SKELETON_BUBBLES.map((b, i) => (
        <div key={i} className={clsx("flex", b.me ? "justify-end" : "justify-start")}>
          <div
            className={clsx(
              "rounded-bubble animate-pulse shadow-[var(--wa-bubble-shadow)] opacity-70",
              b.me ? "bg-wa-out" : "bg-wa-in",
              b.w,
              b.h
            )}
          />
        </div>
      ))}
    </div>
  );
}

function ForwardModal({
  source,
  excludeChatId,
  onClose,
}: {
  source: Message;
  excludeChatId: string;
  onClose: () => void;
}) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    getJSON<Chat[]>("/api/wa/company/chats")
      .then((r) =>
        setChats(r.filter((c) => c.id !== excludeChatId && c.id !== "status@broadcast"))
      )
      .catch(() => setChats([]));
  }, [excludeChatId]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter((c) => (c.name || c.id).toLowerCase().includes(q));
  }, [chats, filter]);

  function toggle(id: string) {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function send() {
    if (picked.size === 0 || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await postJSON<{ forwarded: number; results: any[] }>(
        `/api/wa/company/messages/${encodeURIComponent(source.chatId)}/${encodeURIComponent(source.id)}/forward`,
        { targetChatIds: [...picked] }
      );
      if (r.forwarded < picked.size) {
        setErr(`Sent to ${r.forwarded}/${picked.size}.`);
      }
      onClose();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "forward failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="bg-bg-surface border border-border-subtle rounded-lg shadow-xl w-full max-w-md max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-border-subtle">
          <div className="text-sm font-semibold text-text-primary">
            Forward to…
          </div>
          <div className="text-[12px] text-text-tertiary mt-0.5 truncate">
            {source.type === "text"
              ? source.text?.slice(0, 80)
              : `[${source.type}] ${source.text || ""}`}
          </div>
        </div>
        <div className="px-3 py-2 border-b border-border-subtle">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search chats"
            className="w-full text-[13px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-1.5 outline-none focus:border-text-accent"
          />
        </div>
        <div className="flex-1 overflow-y-auto">
          {visible.length === 0 ? (
            <div className="px-4 py-6 text-center text-text-tertiary text-sm">
              No chats.
            </div>
          ) : (
            <ul>
              {visible.map((c) => {
                const sel = picked.has(c.id);
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => toggle(c.id)}
                      className={clsx(
                        "w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-bg-elevated",
                        sel && "bg-text-accent/10"
                      )}
                    >
                      <span
                        className={clsx(
                          "w-4 h-4 rounded border-2 inline-flex items-center justify-center shrink-0",
                          sel
                            ? "bg-text-accent border-text-accent"
                            : "border-border-subtle"
                        )}
                      >
                        {sel && <Check size={10} className="text-bg-base" />}
                      </span>
                      <span className="text-[13.5px] text-text-primary truncate">
                        {c.name || c.id}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="px-4 py-3 border-t border-border-subtle flex items-center gap-2">
          {err && (
            <span className="text-[12px] text-red-500 flex-1 truncate">
              {err}
            </span>
          )}
          <span className="text-[12px] text-text-tertiary ml-auto">
            {picked.size} selected
          </span>
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || picked.size === 0}
            onClick={send}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Sending…" : "Forward"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Edit box shows mentions as "@Name" (like the composer + bubble) instead of
// the stored WhatsApp-wire "@<digits>"; save reverses it to the wire form and
// hands the surviving mentions to the API so the edit still TAGS the participant
// on WhatsApp (contextInfo.mentionedJid) rather than showing a bare number.
function mentionWireToDisplay(raw: string, mentions?: Message["mentions"]): string {
  let s = raw;
  for (const m of mentions || []) {
    if (m.name && m.digits) s = s.split("@" + m.digits).join("@" + m.name);
  }
  return s;
}
function mentionDisplayToWire(
  disp: string,
  mentions?: Message["mentions"]
): { text: string; mentions: Array<{ jid: string; name: string }> } {
  let s = disp;
  const kept: Array<{ jid: string; name: string }> = [];
  // Longest name first so "@Ann Marie" wins over "@Ann".
  const ordered = [...(mentions || [])]
    .filter((m) => m.name && m.digits)
    .sort((a, b) => (b.name as string).length - (a.name as string).length);
  for (const m of ordered) {
    const token = "@" + (m.name as string);
    if (s.includes(token)) {
      s = s.split(token).join("@" + m.digits);
      kept.push({ jid: m.jid, name: m.name as string });
    }
  }
  return { text: s, mentions: kept };
}

function EditModal({
  source,
  onClose,
}: {
  source: Message;
  onClose: () => void;
}) {
  const [text, setText] = useState(
    mentionWireToDisplay(source.text || "", source.mentions)
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    const disp = text.trim();
    if (!disp || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const { text: wire, mentions } = mentionDisplayToWire(disp, source.mentions);
      await postJSON(
        `/api/wa/company/messages/${encodeURIComponent(source.chatId)}/${encodeURIComponent(source.id)}/edit`,
        mentions.length ? { text: wire, mentions } : { text: wire }
      );
      onClose();
    } catch (e) {
      const err = e as { body?: { error?: string }; message?: string };
      setErr(err?.body?.error || err?.message || "edit failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="bg-bg-surface border border-border-subtle rounded-lg shadow-xl w-full max-w-md flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-border-subtle">
          <div className="text-sm font-semibold text-text-primary">Edit message</div>
          <div className="text-[12px] text-text-tertiary mt-0.5">
            Edits sync to WhatsApp within ~15 minutes of sending.
          </div>
        </div>
        <div className="px-4 py-3">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            autoFocus
            className="w-full text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent resize-none"
          />
        </div>
        <div className="px-4 py-3 border-t border-border-subtle flex items-center gap-2">
          {err && (
            <span className="text-[12px] text-red-500 flex-1 truncate">{err}</span>
          )}
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated ml-auto"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !text.trim()}
            onClick={save}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Phase 3F — Contact card share. Sends a vCard via the existing send-media
// pipeline. Minimal UI: name + phone, one contact per modal (multi-contact
// support is a server-side capability we don't expose to the UI yet —
// rarely needed for support workflows).
function ContactShareModal({
  chatId,
  onClose,
}: {
  chatId: string;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function send() {
    if (!name.trim() || !phone.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON("/api/wa/company/send/contact", {
        chatId,
        contacts: [{ name: name.trim(), phone: phone.trim() }],
      });
      onClose();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "send failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="bg-bg-surface border border-border-subtle rounded-lg shadow-xl w-full max-w-sm"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-border-subtle">
          <div className="text-sm font-semibold text-text-primary">
            Share a contact
          </div>
          <div className="text-[12px] text-text-tertiary mt-0.5">
            Customer gets a tap-to-save WhatsApp contact card.
          </div>
        </div>
        <div className="p-4 space-y-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 100))}
            placeholder="Display name"
            className="w-full text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
            autoFocus
          />
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/[^\d+ ()-]/g, "").slice(0, 30))}
            placeholder="Phone (+country code)"
            className="w-full text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
          />
          {err && <div className="text-xs text-red-500">{err}</div>}
        </div>
        <div className="px-4 py-3 border-t border-border-subtle flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !name.trim() || !phone.trim()}
            onClick={send}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Sending…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Phase 3F — Location share. Tries geolocation API for the operator's
// current position; falls back to manual lat/lng input. Optional
// name/address labels render as the pin title in the customer's
// preview tile.
function LocationShareModal({
  chatId,
  onClose,
}: {
  chatId: string;
  onClose: () => void;
}) {
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  function useMyLocation() {
    if (!navigator.geolocation) {
      setErr("Geolocation not supported in this browser.");
      return;
    }
    setErr(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLat(String(pos.coords.latitude.toFixed(6)));
        setLng(String(pos.coords.longitude.toFixed(6)));
      },
      (e) => setErr(e.message || "could not get location"),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }

  async function send() {
    const latitude = Number(lat);
    const longitude = Number(lng);
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      busy
    )
      return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON("/api/wa/company/send/location", {
        chatId,
        latitude,
        longitude,
        name: name.trim() || undefined,
        address: address.trim() || undefined,
      });
      onClose();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "send failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="bg-bg-surface border border-border-subtle rounded-lg shadow-xl w-full max-w-sm"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-border-subtle">
          <div className="text-sm font-semibold text-text-primary">
            Share a location
          </div>
          <div className="text-[12px] text-text-tertiary mt-0.5">
            Customer sees a static-map preview that opens in their maps app.
          </div>
        </div>
        <div className="p-4 space-y-3">
          <button
            type="button"
            onClick={useMyLocation}
            className="text-xs px-3 py-1.5 rounded-md border border-border-subtle text-text-accent hover:bg-bg-elevated inline-flex items-center gap-1"
          >
            <MapPin size={12} /> Use my current location
          </button>
          <div className="grid grid-cols-2 gap-2">
            <input
              value={lat}
              onChange={(e) => setLat(e.target.value)}
              placeholder="Latitude"
              className="text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
            />
            <input
              value={lng}
              onChange={(e) => setLng(e.target.value)}
              placeholder="Longitude"
              className="text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
            />
          </div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 200))}
            placeholder="Place name (optional)"
            className="w-full text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
          />
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value.slice(0, 500))}
            placeholder="Address (optional)"
            className="w-full text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
          />
          {err && <div className="text-xs text-red-500">{err}</div>}
        </div>
        <div className="px-4 py-3 border-t border-border-subtle flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="text-sm px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !lat || !lng}
            onClick={send}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Sending…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------
// Chat-thread-specific helpers. Generic date/time formatters live in
// `@/lib/datetime` so the chat list and any future quoted/reply preview
// pull from the same source of truth.
// -----------------------------------------------------------------------

/**
 * True when this message should be preceded by a date separator. First
 * message in the list always shows a separator. Subsequent messages show
 * a separator only when the local date differs from the previous row.
 *
 * Designed for incremental paged loads: the calling map() walks the
 * combined messages array, so a "previous" message exists whenever the
 * boundary is internal. The boundary at the top of an older page becomes
 * the new "first" position on its render pass and naturally shows a
 * fresh separator.
 */
function shouldShowDateSeparator(curr: Message, prev?: Message): boolean {
  if (!curr || !isValidTs(curr.ts)) return false;
  if (!prev || !isValidTs(prev.ts)) return true;
  const c = new Date(curr.ts);
  const p = new Date(prev.ts);
  return c.toDateString() !== p.toDateString();
}

// Sender label resolution lives in `@/lib/sender` so the chat list, this
// header, and any future quoted/reply preview all consume one source of
// truth. The shared helper rejects WhatsApp internal IDs (120363*) so a
// group/community/newsletter JID never leaks into the bubble as a
// fake-looking "+120363..." phone number.

/**
 * Centered date pill, WhatsApp-Web style. Light translucent badge with
 * uppercase tracking. Skips render on empty label so an invalid
 * timestamp doesn't produce an empty pill.
 */
function DateSeparator({ label }: { label: string }) {
  if (!label) return null;
  return (
    <div className="flex justify-center my-3">
      <div className="px-3 py-1 rounded-md bg-wa-panel/80 light:bg-wa-panel light:shadow-[var(--wa-bubble-shadow)] text-[12px] tracking-wide text-wa-text-muted font-medium shadow-sm">
        {label}
      </div>
    </div>
  );
}

function StatusTick({
  status,
  me,
  failed,
}: {
  status?: number;
  me: boolean;
  failed?: boolean;
}) {
  if (!me) return null;
  // Failed takes precedence over any stale status (a dead-lettered send sits
  // at status 0 — without this branch it would render an endless clock).
  if (failed) return <AlertCircle size={14} className="text-red-500" />;
  if (status === undefined) return null;
  if (status <= 1) return <Clock size={13} className="text-wa-text-muted" />;
  if (status === 2) return <Check size={15} className="text-wa-text-muted" />;
  if (status === 3) return <CheckCheck size={15} className="text-wa-text-muted" />;
  return <CheckCheck size={15} className="text-wa-out-tick" />;
}

/** Inline "Retry" affordance shown beside a failed outgoing bubble. */
function RetryButton({ onRetry }: { onRetry?: () => void }) {
  if (!onRetry) return null;
  return (
    <button
      type="button"
      onClick={onRetry}
      title="Retry sending"
      className="inline-flex items-center gap-0.5 text-red-500 hover:underline"
    >
      <RefreshCw size={11} />
      Retry
    </button>
  );
}

// Viewport-aware popover anchored to a trigger element. Renders through a portal
// to <body> with fixed positioning so it can never be clipped by an ancestor's
// `overflow` (the chat message list scrolls) or pushed off-screen on a narrow /
// split-screen viewport. On open — and on every resize / scroll — it measures the
// trigger against the live viewport and:
//   • opens below the trigger, flipping above when there's no room below;
//   • right-aligns to the trigger (the menu's established look — it grows toward
//     the chat centre), flipping to left-align when that would spill off-screen;
//   • clamps both axes to an 8px margin as a final never-clip guarantee.
// `transform-origin` tracks the resolved side so the existing wa-menu-in scale-in
// still springs from the trigger corner. All markup/classes come from the caller,
// so appearance and behaviour are unchanged — only the positioning mechanism.
const useIsoLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

type AnchoredPopoverPos = { top: number; left: number; origin: string };

function AnchoredPopover({
  anchorRef,
  open,
  onClose,
  className,
  role,
  children,
}: {
  anchorRef: RefObject<HTMLElement>;
  open: boolean;
  onClose: () => void;
  className?: string;
  role?: string;
  children: ReactNode;
}) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<AnchoredPopoverPos | null>(null);

  useIsoLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const compute = () => {
      const anchor = anchorRef.current;
      const pop = popRef.current;
      if (!anchor || !pop) return;
      const t = anchor.getBoundingClientRect();
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const M = 8; // viewport safety margin
      const GAP = 4; // matches the previous mt-1 trigger offset

      // Vertical: below by default; flip above when it would overflow the bottom
      // and there's room above. Clamp so it can never leave the viewport.
      let top = t.bottom + GAP;
      let vSide = "top";
      if (top + h > vh - M && t.top - GAP - h >= M) {
        top = t.top - GAP - h;
        vSide = "bottom";
      }
      top = Math.min(Math.max(top, M), Math.max(M, vh - h - M));

      // Horizontal: right-align to the trigger (grows left, the existing look).
      // Flip to left-align if that spills off the left edge. Clamp last.
      let left = t.right - w;
      let hSide = "right";
      if (left < M) {
        left = t.left;
        hSide = "left";
      }
      left = Math.min(Math.max(left, M), Math.max(M, vw - w - M));

      setPos({ top, left, origin: `${vSide} ${hSide}` });
    };
    compute();
    window.addEventListener("resize", compute);
    // capture:true — inner scroll containers' scroll events don't bubble, but
    // they're observable during the capture phase, keeping the menu pinned.
    window.addEventListener("scroll", compute, true);
    return () => {
      window.removeEventListener("resize", compute);
      window.removeEventListener("scroll", compute, true);
    };
  }, [open, anchorRef]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[55]"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      />
      <div
        ref={popRef}
        role={role}
        onClick={(e) => e.stopPropagation()}
        className={clsx("z-[60]", className)}
        style={{
          position: "fixed",
          top: pos?.top ?? 0,
          left: pos?.left ?? 0,
          transformOrigin: pos?.origin ?? "top right",
          // Hidden for the one layout pass before measurements exist so it never
          // flashes at the wrong spot; useIsoLayoutEffect positions it before
          // paint, so wa-menu-in still animates from the correct origin.
          visibility: pos ? "visible" : "hidden",
        }}
      >
        {children}
      </div>
    </>,
    document.body
  );
}

function Bubble({
  sessionId,
  m,
  isGroup,
  grouped,
  myUserId,
  isAdmin,
  onReply,
  onReact,
  onDelete,
  onUndoDelete,
  onForward,
  onEdit,
  onInfo,
  onOpenTicket,
  onAttachTicket,
  pinned = false,
  starred = false,
  onPin,
  onStar,
  onRetry,
  onJumpToQuoted,
  upload,
  onCancelUpload,
  teamNames,
  memberByDigits,
  senderNameByDigits,
  onOpenContact,
  authorNameById,
}: {
  sessionId: string;
  m: Message;
  isGroup: boolean;
  grouped: boolean;
  myUserId: number | null;
  isAdmin: boolean;
  onReply?: () => void;
  onReact?: (emoji: string) => void;
  onDelete?: (scope: "me" | "everyone") => void;
  onUndoDelete?: () => void;
  onForward?: () => void;
  onEdit?: () => void;
  /** Own outbound message: open "Message info" (Read by / Delivered to). */
  onInfo?: () => void;
  /** Client message in a tagged group: open a ticket owned by whoever clicks. */
  onOpenTicket?: () => void;
  /** Same client messages: add it to an earlier ticket of that client. */
  onAttachTicket?: () => void;
  /** Pinned in this chat right now (WhatsApp pin). */
  pinned?: boolean;
  /** Starred by the signed-in user. */
  starred?: boolean;
  /** Pin (opens the length dialog) or, when `pinned`, unpin. Writers only. */
  onPin?: () => void;
  /** Star or, when `starred`, unstar. */
  onStar?: () => void;
  onRetry?: () => void;
  /** Tap on the reply preview: go to the quoted original, in this chat or the one it lives in. */
  onJumpToQuoted?: (quoted: NonNullable<Message["quoted"]>) => void;
  /** Live transfer state while this outgoing attachment uploads. */
  upload?: { pct: number; size: number; abort?: () => void };
  onCancelUpload?: () => void;
  teamNames?: Set<string>;
  memberByDigits?: Map<string, string>;
  /** Names WhatsApp already resolved on visible messages, keyed by bare
      digits — the second lookup for naming a reactor. */
  senderNameByDigits?: Map<string, string>;
  /** Message id -> its author's display name (see ChatPanel), for quotes. */
  authorNameById?: Map<string, string>;
  /** Tap a person in the "who reacted" sheet: their chat + Contact info. */
  onOpenContact?: (jid: string) => void;
}) {
  const me = m.fromMe;
  const time = formatMessageTime(m.ts);
  const [reactOpen, setReactOpen] = useState(false);
  // WhatsApp-Web-style action menu: the ⌄ trigger opens a compact dropdown
  // (React / Reply / Forward / Delete) instead of an always-visible icon row.
  const [menuOpen, setMenuOpen] = useState(false);
  // Tap-to-reveal on touch devices. Desktop keeps hover (group-hover/bubble).
  // On (hover: none) devices a tap on the bubble toggles the menu trigger so
  // mobile users can reach Reply/React/Forward/Delete without long-press.
  const [touchActionsOpen, setTouchActionsOpen] = useState(false);
  // Ref to the ⌄ trigger so the portaled action popovers can measure it and
  // anchor themselves to the viewport (see AnchoredPopover).
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  // Delete prompt — logic preserved verbatim from the previous toolbar button;
  // only its trigger moved into the dropdown. Shared-inbox model: any agent can
  // delete-for-everyone any outbound message (the company WhatsApp is the single
  // team sender). Inbound can never be revoked (WhatsApp protocol); admin still
  // gets the option on every row — the backend Baileys call no-ops on inbound ids.
  // Was a window.prompt() asking the user to TYPE "1" or "2". Beyond looking
  // nothing like WhatsApp, a native dialog blocks the whole event loop —
  // sockets, timers and the rest of the app freeze until it is dismissed — and
  // a mistyped character silently did nothing. Now a real in-app dialog with
  // one button per outcome.
  const [deleteOpen, setDeleteOpen] = useState(false);
  // "Delete for everyone" is OUTBOUND-ONLY, exactly as WhatsApp behaves.
  //
  // It used to also show for admins on inbound rows, which was a false
  // affordance: WhatsApp's protocol has no way to revoke a message you did not
  // send, so the Baileys call simply no-ops. Offering a destructive-looking
  // button that silently does nothing is worse than not offering it — the
  // agent believes the customer's message was recalled when it never was.
  //
  // Shared-inbox note: `me` is `fromMe`, i.e. sent by the company number — so
  // any agent may still revoke any outbound message, since the company
  // WhatsApp is the single team sender.
  const canDeleteForEveryone = me;
  const isTouch = useMemo(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(hover: none)").matches;
  }, []);
  const swipeRef = useRef<{ x: number; y: number; dx: number; on: boolean | null } | null>(null);
  const swipeRowRef = useRef<HTMLDivElement>(null);
  const swipeIconRef = useRef<HTMLDivElement>(null);

  // Deleted-for-everyone: do NOT hide the message. Keep it fully visible
  // (content, media, reactions, sender attribution) and instead flag it with a
  // small "deleted" tag in the meta row (next to the timestamp, below) so the
  // team can still read what was deleted. `m.text` and sender state are
  // preserved on `m` across the message-update merge in useMessages.
  // Media bubbles hug their content with tight padding (WhatsApp-style); text
  // bubbles keep the roomier text padding. MediaSlot renders nothing for type
  // "text", so this also answers "is there a media card in this bubble?".
  const isMedia = m.type !== "text";
  // WhatsApp shows a message of only 1–3 emoji large and keeps the bubble.
  const jumbo = !isMedia && m.text ? jumboEmojiCount(m.text) : 0;
  // Incoming group bubbles get a "+<phone> ~<name>" header matching the
  // WhatsApp Web style. Outgoing bubbles never show a phone label —
  // portalSenderLabel still drives the operator badge below.
  // Rows ingested through the history path stored the GROUP's own jid as
  // `sender` and the group's subject as `sender_name` (the real participant
  // was never persisted). REST getMessages sanitizes that away with its
  // `jid <> chat_id` guards, but the socket/emit path has no such guard and
  // ships the raw value — so the same message renders with no header after a
  // refetch and with "Global Admin Team (…)" as the author when it arrives
  // live. Never let a group speak as one of its own participants: drop the
  // name, and senderDisplayLabel's internal-namespace branch then hides the
  // header entirely rather than printing a meaningless 18-digit "+id".
  const senderIsGroupItself = !!m.sender && m.sender.endsWith("@g.us");
  const senderLabel = !me && isGroup
    ? senderIsGroupItself
      ? senderDisplayLabel(m.sender, null, null)
      : senderDisplayLabel(m.sender, m.senderName, m.pushName)
    : null;
  // A saved/renamed contact has a backing row in `contacts` whose custom_name,
  // saved name, verified_name, or notify is non-NULL — surfaced by the backend
  // as `senderIsSaved`. We trust the flag instead of comparing the resolved
  // name to pushName (Issue #4: that comparison renders "+phone ~Rahul" when
  // admin renames to a string matching the contact's pushName).
  const resolvedSenderName = senderIsGroupItself ? "" : (m.senderName || "").trim();
  const savedSender =
    !!senderLabel &&
    !senderLabel.system &&
    !!resolvedSenderName &&
    !!m.senderIsSaved;

  const column = (
    // Column layout so the reactions chip rendered as a sibling below
    // the bubble (NOT absolute) participates in the document flow and
    // pushes the next message down instead of overlapping it. Side
    // alignment is preserved via items-end / items-start so the bubble
    // still sits on the correct edge of the chat panel.
    <div
      className={clsx(
        "group/bubble flex flex-col",
        me ? "items-end" : "items-start",
        !me && isGroup && "flex-1 min-w-0"
      )}
    >
      <div
        onClick={() => {
          // Touch devices have no hover state — tap the bubble to reveal
          // the actions row, tap elsewhere (handled by the fixed overlay
          // below) to dismiss. Desktop ignores this; hover still drives
          // visibility there.
          if (isTouch) setTouchActionsOpen((v) => !v);
        }}
        className={clsx(
          // overflow-wrap:anywhere instead of break-words so long URLs and
          // unbroken tokens wrap inside the bubble instead of pushing the
          // bubble past max-w and overflowing the chat-panel right edge.
          // Mobile cap is 85% of the chat-panel width (matches WhatsApp's
          // own mobile bubble width); desktop tightens to 65% so a wide
          // screen doesn't render a single-row bubble that spans half the
          // monitor.
          "relative min-w-0 text-[14.2px] leading-[19px] whitespace-pre-wrap [overflow-wrap:anywhere]",
          // Media bubbles hug their preview (w-fit) and cap at a WhatsApp-
          // Web-style ~400px so a landscape photo doesn't span 65% of a
          // wide monitor; caption wraps to the image's width below it.
          // Text bubbles keep the roomier text padding and looser cap.
          isMedia
            ? clsx(
                "p-1 w-fit max-w-[85%] md:max-w-[400px]",
                // A caption must not widen the bubble past its photo (it
                // wraps to the photo's width, below); this floor keeps the
                // bubble readable while the image loads or for tiny images.
                m.text && "min-w-[min(240px,85%)]"
              )
            : "pl-[9px] pr-[7px] pt-1.5 pb-2 max-w-[85%] md:max-w-[65%]",
          "shadow-[var(--wa-bubble-shadow)]",
          me ? "bg-wa-out text-wa-text" : "bg-wa-in text-wa-text",
          grouped
            ? "rounded-bubble"
            : me
              ? "rounded-bubble rounded-tr-sm bubble-tail-r"
              : "rounded-bubble rounded-tl-sm bubble-tail-l"
        )}
      >
        {m.isForwarded && (
          <div className="mb-1 flex items-center gap-1 text-[11.5px] italic text-wa-text-muted">
            <CornerUpRight size={11} className="opacity-80" />
            <span>Forwarded</span>
          </div>
        )}
        {m.quoted &&
          (() => {
            const quote = (
              <QuotedBlock
                quoted={m.quoted}
                me={me}
                onJump={onJumpToQuoted}
                senderNameByDigits={senderNameByDigits}
                authorNameById={authorNameById}
              />
            );
            // Same width rule as the caption: a long quote must not widen a
            // photo bubble.
            return isMedia ? <div className="w-0 min-w-full">{quote}</div> : quote;
          })()}
        {isTouch && touchActionsOpen && (
          <div
            className="fixed inset-0 z-20"
            onClick={(e) => {
              e.stopPropagation();
              setTouchActionsOpen(false);
              setMenuOpen(false);
              setReactOpen(false);
            }}
          />
        )}
        {/* WhatsApp-Web-style action menu. A single ⌄ trigger pinned to the
            bubble's top-right corner, hidden by default and revealed on hover
            (desktop) or bubble-tap (touch). Clicking it opens a compact
            dropdown that REUSES the existing Reply / React / Forward / Delete
            handlers verbatim — only the access pattern changed, no business
            logic. Stays visible while the dropdown or the reaction picker is
            open so neither vanishes mid-interaction. */}
        {(onReply || onReact || onForward || onInfo || onOpenTicket || onAttachTicket || onPin || onStar || onDelete) && (
          <div
            className={clsx(
              "absolute top-0.5 right-0.5 z-30 transition-opacity duration-150",
              menuOpen || reactOpen || (isTouch && touchActionsOpen)
                ? "opacity-100"
                : "opacity-0 group-hover/bubble:opacity-100"
            )}
          >
            <button
              ref={menuTriggerRef}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setReactOpen(false);
                setMenuOpen((v) => !v);
              }}
              className="bg-bg-elevated/90 backdrop-blur-sm border border-border-subtle text-text-tertiary hover:text-text-accent rounded-full w-6 h-6 inline-flex items-center justify-center shadow active:scale-95 touch-manipulation"
              title="Message actions"
              aria-label="Message actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <ChevronDown size={15} />
            </button>

            {/* Dropdown (React / Reply / Forward / Delete). Rendered through
                AnchoredPopover so it's portaled to <body> with viewport-aware
                fixed positioning — never clipped by the scrolling message list
                nor pushed off a narrow / split-screen viewport. Items + handlers
                are unchanged. */}
            <AnchoredPopover
              anchorRef={menuTriggerRef}
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              role="menu"
              className={clsx(
                "min-w-[176px] max-w-[calc(100vw-1rem)] overflow-hidden",
                "rounded-xl border border-border-subtle bg-bg-elevated py-1 shadow-lg",
                "animate-[wa-menu-in_120ms_ease-out]"
              )}
            >
              {onReact && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setReactOpen(true);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <SmilePlus size={16} className="opacity-80" />
                  React
                </button>
              )}
              {onReply && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onReply();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <Reply size={16} className="opacity-80" />
                  Reply
                </button>
              )}
              {onEdit && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onEdit();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <Pencil size={16} className="opacity-80" />
                  Edit
                </button>
              )}
              {onForward && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onForward();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <Forward size={16} className="opacity-80" />
                  Forward
                </button>
              )}
              {onPin && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onPin();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  {pinned ? <PinOff size={16} className="opacity-80" /> : <Pin size={16} className="opacity-80" />}
                  {pinned ? "Unpin" : "Pin"}
                </button>
              )}
              {onStar && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onStar();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  {starred ? <StarOff size={16} className="opacity-80" /> : <Star size={16} className="opacity-80" />}
                  {starred ? "Unstar" : "Star"}
                </button>
              )}
              {onOpenTicket && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenTicket();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <Ticket size={16} className="opacity-80" />
                  Open ticket
                </button>
              )}
              {onAttachTicket && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onAttachTicket();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <TicketPlus size={16} className="opacity-80" />
                  Attach to ticket
                </button>
              )}
              {onInfo && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onInfo();
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-text-secondary hover:bg-wa-hover hover:text-text-primary transition-colors touch-manipulation"
                >
                  <Info size={16} className="opacity-80" />
                  Message info
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setDeleteOpen(true);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2 text-[13.5px] text-red-500 hover:bg-wa-hover transition-colors touch-manipulation"
                >
                  <Trash2 size={16} className="opacity-90" />
                  Delete
                </button>
              )}
            </AnchoredPopover>

            {deleteOpen && onDelete && (
              <DeleteMessageDialog
                canDeleteForEveryone={canDeleteForEveryone}
                onCancel={() => setDeleteOpen(false)}
                onConfirm={(scope) => {
                  setDeleteOpen(false);
                  onDelete(scope);
                }}
              />
            )}

            {/* Quick-reaction picker — opened by the dropdown's "React" item.
                Same six emojis + same onReact(emoji) call. Shares AnchoredPopover
                so it's anchored to the trigger and viewport-clamped identically. */}
            <AnchoredPopover
              anchorRef={menuTriggerRef}
              open={!!onReact && reactOpen}
              onClose={() => setReactOpen(false)}
              className={clsx(
                "max-w-[calc(100vw-1rem)]",
                "bg-bg-surface border border-border-subtle rounded-full shadow-lg px-1.5 py-1 flex gap-0.5",
                "animate-[wa-menu-in_120ms_ease-out]"
              )}
            >
              {["👍", "❤️", "😂", "😮", "😢", "🙏"].map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => {
                    setReactOpen(false);
                    onReact?.(emoji);
                  }}
                  className="text-[20px] leading-none hover:scale-125 active:scale-110 transition-transform px-1.5 py-0.5 touch-manipulation"
                >
                  {emoji}
                </button>
              ))}
            </AnchoredPopover>
          </div>
        )}
        {!grouped && senderLabel && (savedSender || senderLabel.phone || senderLabel.name) && (
          <div
            className="mb-0.5 flex items-baseline gap-1.5 text-[13px] leading-tight"
            style={{ "--wa-sender": senderColorVar(m.sender) } as React.CSSProperties}
          >
            {savedSender ? (
              // Address-book / renamed contact → clean name (custom_name first),
              // no phone and no "~" marker, matching WhatsApp's saved-contact UI.
              <span className="font-semibold text-wa-out-tick light:text-[var(--wa-sender)]">
                {resolvedSenderName}
              </span>
            ) : (
              <>
                {senderLabel.phone && (
                  <span className="font-semibold text-wa-out-tick light:text-[var(--wa-sender)]">
                    {senderLabel.phone}
                  </span>
                )}
                {senderLabel.name && (
                  <span
                    className={clsx(
                      "text-wa-text-muted",
                      senderLabel.system && "italic",
                    )}
                  >
                    {/* Unsaved sender → WhatsApp-style "~pushName". A rendered
                        group message always has a real participant (system
                        events are filtered server-side), so an unresolved
                        sender shows "Unknown", never "WhatsApp System". */}
                    {senderLabel.system ? "Unknown" : `~${senderLabel.name}`}
                  </span>
                )}
              </>
            )}
          </div>
        )}
        {me && !grouped && portalSenderLabel(m) && (
          <div className="text-[12px] font-semibold text-wa-out-tick light:text-wa-link mb-0.5">
            {portalSenderLabel(m)}
          </div>
        )}
        <MediaSlot
          sessionId={sessionId}
          m={m}
          me={me}
          upload={upload}
          onCancelUpload={onCancelUpload}
        />
        {m.text && (
          <div
            className={clsx(
              // WhatsApp-style rendering for long technical logs (e.g. FIX
              // messages): preserve every backend newline + all whitespace
              // (pre-wrap, never collapse spaces), and let unbroken tokens
              // wrap onto the next line instead of overflowing the bubble.
              // Set explicitly on the text element itself (not just inherited
              // from the bubble) so wrapping is guaranteed. Display-only — the
              // DOM text is unchanged, so a copy stays byte-identical.
              "whitespace-pre-wrap [overflow-wrap:anywhere] [word-break:break-word]",
              // w-0 + min-w-full: the caption adds nothing to the bubble's
              // width, then fills whatever the media set, so it wraps at the
              // photo's edge as on WhatsApp instead of stretching the bubble.
              isMedia && "px-1.5 pb-0.5 w-0 min-w-full",
              // Deleted on WhatsApp (kept for the team): the text turns red,
              // the same red as Delete / failed sends, beside the "deleted" mark.
              m.deletedForEveryoneAt && "text-red-500",
              jumbo === 1 && "text-[36px] leading-[44px]",
              jumbo === 2 && "text-[30px] leading-[38px]",
              jumbo === 3 && "text-[26px] leading-[34px]"
            )}
          >
            <MessageBodyText
              text={m.text}
              mentions={m.mentions}
              teamNames={teamNames}
              memberByDigits={memberByDigits}
            />
            {/* WhatsApp's trailing spacer: an invisible copy of the time/ticks
                reserves room at the end of the last line, so the real meta
                (absolute, bottom-right) sits beside short text instead of
                forcing its own line. select-none keeps it out of copies. */}
            <span
              aria-hidden
              className="invisible select-none inline-flex items-center gap-1 ml-2.5 text-[11px] leading-none"
            >
              <BubbleMeta m={m} me={me} time={time} pinned={pinned} starred={starred} onRetry={onRetry} />
            </span>
          </div>
        )}
        {/* Caption-less media bubbles: render the meta row as a flex
            block underneath the media instead of a `float-right`. A
            floated child contributes its own width to the parent's
            shrink-wrap (w-fit) calculation, which is what was causing
            the bubble to stretch past the video's natural width with a
            dead zone for the timestamp. A block-level flex row only
            contributes its min-content width, so the bubble now hugs
            the video while the timestamp still sits flush right. */}
        {isMedia && !m.text ? (
          <div className="flex justify-end items-center gap-1 px-1.5 pb-0.5 pt-0.5 text-[11px] text-wa-text-muted leading-none">
            <BubbleMeta m={m} me={me} time={time} pinned={pinned} starred={starred} onRetry={onRetry} />
          </div>
        ) : m.text ? (
          <div
            className={clsx(
              "absolute flex items-center gap-1 text-[11px] text-wa-text-muted leading-none",
              isMedia ? "bottom-[7px] right-[10px]" : "bottom-[5px] right-[7px]"
            )}
          >
            <BubbleMeta m={m} me={me} time={time} pinned={pinned} starred={starred} onRetry={onRetry} />
          </div>
        ) : (
          <>
            <div className="float-right -mb-1 ml-2 mt-0.5 flex items-center gap-1 text-[11px] text-wa-text-muted leading-none">
              <BubbleMeta m={m} me={me} time={time} pinned={pinned} starred={starred} onRetry={onRetry} />
            </div>
            <div className="clear-both" />
          </>
        )}
      </div>
      {/* Reactions chip rendered as a SIBLING of the bubble inside the
          column wrapper, not as an absolute child. This keeps it
          attached to the same parent, stays aligned with the bubble's
          edge via the wrapper's items-end / items-start, and pushes
          the next message down instead of floating over it. */}
      {m.reactions && m.reactions.length > 0 && (
        <ReactionsChip
          chatId={m.chatId}
          reactions={m.reactions}
          me={me}
          memberByDigits={memberByDigits}
          senderNameByDigits={senderNameByDigits}
          onOpenContact={onOpenContact}
        />
      )}
    </div>
  );
  // Group chats: WhatsApp puts the sender's photo beside the first bubble of
  // their run and keeps the later bubbles in the same column.
  const row = me || !isGroup ? column : (
    <div
      className="flex items-start gap-1.5"
      style={{ "--wa-sender": senderColorVar(m.sender) } as React.CSSProperties}
    >
      <div className="w-7 shrink-0">
        {!grouped && (
          <Avatar
            src={senderIsGroupItself ? null : m.senderAvatarUrl}
            alt={resolvedSenderName || m.pushName || ""}
            initials={initials(resolvedSenderName || m.pushName || m.sender || "")}
            size={28}
            className="light:bg-[color-mix(in_srgb,var(--wa-sender)_16%,var(--wa-panel))] light:text-[var(--wa-sender)]"
          />
        )}
      </div>
      {column}
    </div>
  );
  if (!onReply || !isTouch) return row;
  // Swipe right to reply, as in WhatsApp's phone app (touch only). The row
  // follows the finger through refs (no re-render per move) and snaps back.
  // The transform is cleared at rest: a transformed ancestor would trap the
  // bubble's `fixed inset-0` tap-away overlay inside the row.
  const move = (dx: number, animate: boolean) => {
    const el = swipeRowRef.current;
    const icon = swipeIconRef.current;
    if (!el || !icon) return;
    el.style.transition = animate ? "transform 180ms ease-out" : "";
    el.style.transform = dx ? `translateX(${dx}px)` : "";
    icon.style.opacity = String(Math.min(dx / SWIPE_REPLY_PX, 1));
    icon.style.transform = `translateY(-50%) scale(${dx >= SWIPE_REPLY_PX ? 1 : 0.7})`;
  };
  const end = () => {
    const s = swipeRef.current;
    swipeRef.current = null;
    if (!s?.on) return;
    if (s.dx >= SWIPE_REPLY_PX) {
      navigator.vibrate?.(15);
      onReply();
    }
    move(0, true);
  };
  return (
    <div
      className="relative touch-pan-y"
      onTouchStart={(e) => {
        const t = e.touches[0];
        swipeRef.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, dx: 0, on: null } : null;
      }}
      onTouchMove={(e) => {
        const s = swipeRef.current;
        if (!s) return;
        const t = e.touches[0];
        const dx = t.clientX - s.x;
        const dy = t.clientY - s.y;
        if (s.on === null) {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          // Decide once: a mostly-horizontal rightward drag is a swipe,
          // anything else stays a normal scroll.
          s.on = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.5;
          if (!s.on) {
            swipeRef.current = null;
            return;
          }
        }
        s.dx = Math.min(Math.max(dx, 0), SWIPE_MAX_PX);
        move(s.dx, false);
      }}
      onTouchEnd={end}
      onTouchCancel={end}
    >
      <div
        ref={swipeIconRef}
        aria-hidden
        className="pointer-events-none absolute left-1 top-1/2 flex h-8 w-8 items-center justify-center rounded-full bg-wa-panel text-wa-text-muted shadow-[var(--wa-bubble-shadow)]"
        style={{ opacity: 0, transform: "translateY(-50%) scale(0.7)", transition: "transform 120ms" }}
      >
        <Reply size={16} />
      </div>
      <div ref={swipeRowRef}>{row}</div>
    </div>
  );
}

/** Drag distance (px) that triggers swipe-to-reply, and how far the row can move. */
const SWIPE_REPLY_PX = 64;
const SWIPE_MAX_PX = 96;

/**
 * Renders a message body inline with mention tokens replaced by their
 * resolved display form, matching WhatsApp/Telegram styling:
 *   "@<Name> body text"  with the "@<Name>" portion highlighted.
 *
 * Resolution priority per "@<digits>" token (mirrors the server-side
 * COALESCE chain in db.js getMessages.mentions):
 *   1. resolved.name from `m.mentions[]` → "@<Name>"
 *      (custom_name → saved name → push_name → verified_name → notify;
 *       backend tries the @lid contact row, then the PN contact row
 *       resolved via group_metadata participants, then the PN-keyed
 *       contact, then the participant snapshot itself.)
 *   2. resolved.phone from `m.mentions[]` → "@+<real phone>"
 *      (only fires when a contact row exists with a phone column;
 *       must win over formatPhoneNumber(digits) below because
 *       `digits` is often a LID alias, not a real phone — formatting
 *       it as +CC NN NN would render a meaningless fake number.)
 *   3. formatPhoneNumber(digits)                          → "@+CC NN NNNNN"
 *      (last-resort cosmetic format for unresolved tokens; only
 *       applied when no mentions row matched.)
 *   4. 8+ digits, not WA-internal 120363* namespace       → "@+<digits>"
 *   5. otherwise (e.g. WA group/community id)             → "@<digits>" verbatim
 *
 * Pure render — does NOT mutate the message, does NOT fan-out to any
 * hook/context. The contacts map is shipped to us by the server (db.js
 * getMessages SQL + sessionManager socket emit) on `message.mentions`.
 */
/**
 * WhatsApp-style inline text formatting → React nodes. Plain runs are handed to
 * `linkify` (so URLs still render), while markers render styled text, matching
 * what WhatsApp/the customer sees:
 *   *bold*   _italic_   ~strikethrough~   ```monospace```
 * A marker pair must wrap at least one character, with no space just inside the
 * markers, and not be glued to an alphanumeric on the outside — so normal chat
 * text (snake_case, a*b, file_names) and prices aren't mangled. Nesting (e.g.
 * `*_bold italic_*`) is handled by recursing on the inner text. This is the leaf
 * the message body routes through instead of calling `linkify` directly.
 */
const WA_FMT =
  /(```[\s\S]+?```|(?<![A-Za-z0-9])\*(?!\s)[^*\n]+?(?<!\s)\*(?![A-Za-z0-9])|(?<![A-Za-z0-9])_(?!\s)[^_\n]+?(?<!\s)_(?![A-Za-z0-9])|(?<![A-Za-z0-9])~(?!\s)[^~\n]+?(?<!\s)~(?![A-Za-z0-9]))/;

function formatWhatsAppText(text: string, keyPrefix: string): React.ReactNode[] {
  if (!text) return [];
  const parts = text.split(WA_FMT);
  const out: React.ReactNode[] = [];
  parts.forEach((part, i) => {
    if (!part) return;
    const key = `${keyPrefix}-w${i}`;
    // Even indices are plain text between tokens; odd indices are the captured
    // formatting tokens.
    if (i % 2 === 0) {
      out.push(...linkify(part, key));
      return;
    }
    if (part.startsWith("```") && part.endsWith("```")) {
      out.push(
        <code
          key={key}
          className="font-mono text-[0.92em] whitespace-pre-wrap [overflow-wrap:anywhere] [word-break:break-word]"
        >
          {part.slice(3, -3)}
        </code>
      );
      return;
    }
    const marker = part[0];
    const inner = part.slice(1, -1);
    if (marker === "*") {
      out.push(
        <strong key={key} className="font-semibold">
          {formatWhatsAppText(inner, key)}
        </strong>
      );
    } else if (marker === "_") {
      out.push(<em key={key}>{formatWhatsAppText(inner, key)}</em>);
    } else if (marker === "~") {
      out.push(
        <span key={key} className="line-through">
          {formatWhatsAppText(inner, key)}
        </span>
      );
    } else {
      out.push(...linkify(part, key));
    }
  });
  return out;
}

/**
 * Render a plain-text segment (one that is NOT a WhatsApp `@<digits>` mention),
 * highlighting any teammate `@<DisplayName>` tokens from the live roster, then
 * formatting whatever remains (WhatsApp markdown + links). With no `teamNames`
 * (or no match) this is exactly `formatWhatsAppText(segment, keyPrefix)`.
 */
function renderTextSegment(
  segment: string,
  keyPrefix: string,
  teamNames?: Set<string>
): React.ReactNode[] {
  if (!segment) return [];
  if (!teamNames || teamNames.size === 0) return formatWhatsAppText(segment, keyPrefix);
  const names = Array.from(teamNames)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (names.length === 0) return formatWhatsAppText(segment, keyPrefix);
  // Whole names only ("@all" must not light up inside "@allowance"); any case,
  // since people type "@All" too.
  const re = new RegExp(`@(${names.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`, "giu");
  const out: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    if (m.index > last)
      out.push(...formatWhatsAppText(segment.slice(last, m.index), `${keyPrefix}-t${key}`));
    out.push(
      <span key={`${keyPrefix}-tm${key++}`} className="font-semibold text-wa-link">
        {m[0]}
      </span>
    );
    last = re.lastIndex;
  }
  if (last < segment.length)
    out.push(...formatWhatsAppText(segment.slice(last), `${keyPrefix}-t${key}`));
  return out;
}

/** Edited / deleted labels, retry, time and ticks shown in a bubble corner. */
function BubbleMeta({
  m,
  me,
  time,
  pinned = false,
  starred = false,
  onRetry,
}: {
  m: Message;
  me: boolean;
  time: string;
  /** Pinned in this chat right now: WhatsApp shows a pin before the time. */
  pinned?: boolean;
  starred?: boolean;
  onRetry?: () => void;
}) {
  return (
    <>
      {m.editedAt ? <span className="italic">edited</span> : null}
      {m.deletedForEveryoneAt ? (
        <span
          className="italic inline-flex items-center gap-0.5"
          title="Deleted on WhatsApp — kept here for the team"
        >
          <Ban size={11} className="-mt-px" />
          deleted
        </span>
      ) : null}
      {me && m.failed && <RetryButton onRetry={onRetry} />}
      {starred ? <Star size={11} className="-mt-px fill-current" aria-label="Starred" /> : null}
      {pinned ? <Pin size={11} className="-mt-px" aria-label="Pinned" /> : null}
      <span>{time}</span>
      <StatusTick status={m.status} me={me} failed={m.failed} />
    </>
  );
}

const graphemes =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
const EMOJI_GRAPHEME_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

/** 1–3 when the text is only that many emoji (spaces ignored), else 0. */
function jumboEmojiCount(text: string): number {
  const t = text.replace(/\s+/g, "");
  if (!t || t.length > 48 || !graphemes) return 0;
  let n = 0;
  for (const { segment } of graphemes.segment(t)) {
    if (!EMOJI_GRAPHEME_RE.test(segment) || ++n > 3) return 0;
  }
  return n;
}

function MessageBodyText({
  text,
  mentions,
  teamNames,
  memberByDigits,
}: {
  text: string;
  mentions?: Message["mentions"];
  teamNames?: Set<string>;
  /** digits → group-member display name; resolves "@<number>" wire tokens to
   *  names so a mention never renders as a raw phone number. Display-only. */
  memberByDigits?: Map<string, string>;
}) {
  // Company number: a tag of it reads "@You", as WhatsApp labels yourself.
  const selfDigits = useSelfDigits();
  if (!text) return null;
  const nodes: React.ReactNode[] = [];
  const re = /@(\d{8,15})\b/g;
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last)
      nodes.push(...renderTextSegment(text.slice(last, m.index), `lk-${last}`, teamNames));
    const digits = m[1];
    if (digits.startsWith("120363")) {
      nodes.push(m[0]);
    } else {
      const resolved = mentions?.find((x) => x.digits === digits);
      // Name first (contact/participant via REST, then group-member map), then
      // phone forms — so a real name always wins over a raw number.
      const display = isSelfMention(digits, resolved?.phone, selfDigits)
        ? "You"
        : resolved?.name ||
          memberByDigits?.get(digits) ||
          resolved?.phone ||
          formatPhoneNumber(digits) ||
          `+${digits}`;
      nodes.push(
        <span key={`mention-${key++}`} className="font-semibold text-wa-link">
          @{display}
        </span>
      );
    }
    last = re.lastIndex;
  }
  if (last < text.length)
    nodes.push(...renderTextSegment(text.slice(last), `lk-${last}`, teamNames));
  return <>{nodes}</>;
}

function QuotedBlock({
  quoted,
  me,
  onJump,
  senderNameByDigits,
  authorNameById,
}: {
  quoted: NonNullable<Message["quoted"]>;
  me: boolean;
  /** Go to the quoted original and flash it (WhatsApp tap-to-jump). */
  onJump?: (quoted: NonNullable<Message["quoted"]>) => void;
  /** digits -> display name, harvested from the thread (see ChatPanel). */
  senderNameByDigits?: Map<string, string>;
  /** Message id -> its author's display name, from the loaded thread (see ChatPanel). */
  authorNameById?: Map<string, string>;
}) {
  const selfDigits = useSelfDigits();
  const previewText = renderMentionedText(quoted.preview, quoted.mentions, selfDigits);
  const typeMarker = quoted.type !== "text" ? `[${quoted.type}]` : "";
  const body = prettifyMediaMarker(previewText || typeMarker);
  // Suppress the entire block when there is nothing to display below the
  // sender. Otherwise an orphan sender row renders on its own and looks
  // like a duplicate label stacked above the portal-sender badge.
  if (!body) return null;
  // Quoted-author resolution, in WhatsApp's own precedence:
  //   1. the original's author as their own bubble shows them, when the
  //      original is loaded — so a contact rename renames their quotes too,
  //      even when the quote identifies them by a LID alias the rename
  //      wasn't saved under (it would otherwise keep their old WhatsApp name)
  //   2. the name the server resolved (REST getMessages fills this in)
  //   3. the same participant's name harvested elsewhere in the thread —
  //      covers rows delivered over the socket / "Load earlier", where
  //      _normalize emits the quote with no senderName at all
  //   4. the existing label fallback ("+<digits>", never a raw JID)
  // Without step 3 a LID-aliased participant renders as "+40476191260926"
  // on socket-delivered rows and as "Iram Mushtaq" after a REST refetch —
  // the same message, two different authors, depending on how it arrived.
  const quotedDigits = quoted.sender
    ? String(quoted.sender).split("@")[0].split(":")[0]
    : "";
  const quotedAuthor =
    (quoted.id ? authorNameById?.get(quoted.id) : "") ||
    quoted.senderName?.trim() ||
    (quotedDigits ? senderNameByDigits?.get(quotedDigits)?.trim() : "") ||
    (quoted.sender ? senderSingleLine(quoted.sender, null, null) : "Message");

  // Tapping the quote jumps to the original, like WhatsApp. Rendered as a
  // <button> only when we actually have an id AND a jump handler, so the block
  // never advertises an affordance it cannot honour.
  const canJump = !!quoted.id && !!onJump;
  const Tag = canJump ? "button" : "div";
  return (
    <Tag
      {...(canJump
        ? {
            type: "button" as const,
            onClick: (e: React.MouseEvent) => {
              // The bubble itself has click handlers (touch action menu) —
              // jumping must not also toggle those.
              e.stopPropagation();
              onJump!(quoted);
            },
            title: "Go to the replied message",
          }
        : {})}
      style={{ "--wa-sender": senderColorVar(quoted.sender) } as React.CSSProperties}
      className={clsx(
        "mb-1 rounded-md px-2 py-1 border-l-4 text-[12.5px] bg-black/10 dark:bg-white/5 block w-full text-left",
        "light:bg-[var(--wa-quote-bg)] light:border-[var(--wa-sender)]",
        canJump && "cursor-pointer hover:bg-black/20 dark:hover:bg-white/10 transition-colors",
        me ? "border-status-online" : "border-text-accent"
      )}
    >
      <div className="text-[11px] font-semibold opacity-80 light:opacity-100 light:text-[var(--wa-sender)] truncate">
        {quotedAuthor}
      </div>
      <div className="text-wa-text-muted truncate">{body}</div>
    </Tag>
  );
}

function ReactionsChip({
  chatId,
  reactions,
  me,
  memberByDigits,
  senderNameByDigits,
  onOpenContact,
}: {
  chatId: string;
  reactions: NonNullable<Message["reactions"]>;
  me: boolean;
  memberByDigits?: Map<string, string>;
  senderNameByDigits?: Map<string, string>;
  onOpenContact?: (jid: string) => void;
}) {
  // Tapping the chip opens the "who reacted" sheet, like WhatsApp.
  const [whoOpen, setWhoOpen] = useState(false);
  // Group by emoji and count.
  const grouped = new Map<string, number>();
  for (const r of reactions) {
    if (!r?.emoji) continue;
    grouped.set(r.emoji, (grouped.get(r.emoji) || 0) + 1);
  }
  if (grouped.size === 0) return null;
  // Pill under the bubble's bottom edge, the way WhatsApp draws it:
  //   * `-mt-1.5` overlaps only the bubble's bottom padding (6px), so the
  //     pill touches the bubble without covering its last line of text.
  //   * Background = the incoming-bubble colour (`wa-in`: #202C33 dark,
  //     white light) with a 2px ring in the wallpaper colour, which cuts
  //     it out cleanly where it meets the bubble. A soft shadow lifts it.
  //   * Inset from the bubble's outer edge: `mr-2` outgoing, `ml-2`
  //     incoming. `mb-1` keeps it clear of the next message.
  // It's a sibling of the bubble in the column wrapper (not absolute), so
  // it scrolls with the bubble and pushes the next message down.
  const total = reactions.filter((r) => r?.emoji).length;

  return (
    <>
      <button
        type="button"
        onClick={() => setWhoOpen(true)}
        aria-label={`${total} reaction${total === 1 ? "" : "s"} — see who reacted`}
        title="See who reacted"
        className={clsx(
          "relative z-10 -mt-1.5 mb-1 inline-flex h-[26px] items-center gap-1 rounded-full border-2 border-wa-wallpaper bg-wa-in px-1.5 shadow-[var(--wa-bubble-shadow)] hover:bg-wa-hover transition-colors",
          me ? "mr-2" : "ml-2"
        )}
      >
        {[...grouped.entries()].map(([emoji, count]) => (
          <span key={emoji} className="text-[15px] leading-none inline-flex items-center">
            <span>{emoji}</span>
            {count > 1 && (
              <span className="ml-0.5 text-[12px] font-medium text-wa-text-muted">
                {count}
              </span>
            )}
          </span>
        ))}
      </button>
      {whoOpen && (
        <ReactionDetails
          chatId={chatId}
          reactions={reactions}
          memberByDigits={memberByDigits}
          senderNameByDigits={senderNameByDigits}
          onOpenContact={onOpenContact}
          onClose={() => setWhoOpen(false)}
        />
      )}
    </>
  );
}

/** One reactor, as `GET /chats/:chatId/people` names them. */
type Reactor = {
  jid: string;
  self: boolean;
  name: string | null;
  /** Digits only; null when WhatsApp hides the number (a privacy LID with no known phone). */
  phone: string | null;
  /** Their phone JID, to open their chat; null when the number is unknown. */
  pnJid: string | null;
  avatarUrl: string | null;
};

/**
 * "Who reacted" sheet — the list behind a reaction chip.
 *
 * Grouped by emoji, newest first within each group, matching WhatsApp.
 *
 * A reaction is stored under whatever JID WhatsApp sent, often a privacy
 * `<digits>@lid` whose digits are not a phone number, so the server names the
 * reactors (`/people`, the same resolution as the group's member list). Until
 * that answers, and for anyone it can't name, the bubbles' own lookups
 * (`memberByDigits`, `senderNameByDigits`) and a real phone number fill in.
 * Tapping a person opens their chat with Contact info, like WhatsApp.
 */
function ReactionDetails({
  chatId,
  reactions,
  memberByDigits,
  senderNameByDigits,
  onOpenContact,
  onClose,
}: {
  chatId: string;
  reactions: NonNullable<Message["reactions"]>;
  memberByDigits?: Map<string, string>;
  senderNameByDigits?: Map<string, string>;
  onOpenContact?: (jid: string) => void;
  onClose: () => void;
}) {
  // Esc closes the sheet, not the chat — claim the key so the widget's
  // window-level handler doesn't also fire.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const senderKey = reactions
    .map((r) => (r?.emoji && r.sender ? r.sender : ""))
    .filter(Boolean)
    .sort()
    .join(",");
  const [people, setPeople] = useState<Map<string, Reactor> | null>(null);
  useEffect(() => {
    if (!senderKey) return;
    let alive = true;
    const jids = [...new Set(senderKey.split(","))].join(",");
    getJSON<{ people: Reactor[] }>(
      `/api/wa/company/chats/${encodeURIComponent(chatId)}/people?jids=${encodeURIComponent(jids)}`
    )
      .then((r) => {
        if (alive) setPeople(new Map(r.people.map((p) => [p.jid, p])));
      })
      .catch(() => {
        if (alive) setPeople(new Map());
      });
    return () => {
      alive = false;
    };
  }, [chatId, senderKey]);

  function who(sender: string | null): { name: string; phoneLabel: string | null; person: Reactor | null } {
    const person = (sender && people?.get(sender)) || null;
    if (person?.self) return { name: "You", phoneLabel: null, person };
    // Strip the :device suffix and the @domain: the local maps key on bare digits.
    const digits = String(sender || "").split("@")[0].split(":")[0];
    const phone = person?.phone || (String(sender || "").endsWith("@s.whatsapp.net") ? digits : null);
    const phoneLabel = phone ? formatPhoneNumber(phone) || `+${phone}` : null;
    const named = person?.name || memberByDigits?.get(digits) || senderNameByDigits?.get(digits) || null;
    if (named) return { name: named, phoneLabel, person };
    // A privacy ID's digits are not a number: never show them as one.
    return { name: phoneLabel || (people ? "Hidden number" : "…"), phoneLabel: null, person };
  }

  const groups = new Map<string, NonNullable<Message["reactions"]>>();
  for (const r of reactions) {
    if (!r?.emoji) continue;
    const list = groups.get(r.emoji) || [];
    list.push(r);
    groups.set(r.emoji, list);
  }
  for (const list of groups.values()) list.sort((a, b) => b.ts - a.ts);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Reactions"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[360px] max-h-[70vh] overflow-y-auto rounded-lg bg-wa-panel shadow-2xl animate-[wa-menu-in_120ms_ease-out]"
      >
        <div className="px-4 py-3 border-b border-wa-divider text-[15px] font-medium text-wa-text">
          Reactions
        </div>
        <ul className="py-1">
          {[...groups.entries()].map(([emoji, list]) =>
            list.map((r, i) => {
              const { name, phoneLabel, person } = who(r.sender);
              const openJid = person && !person.self && onOpenContact ? person.pnJid : null;
              const row = (
                <>
                  <Avatar
                    src={person?.avatarUrl ? mediaUrl(person.avatarUrl) : null}
                    alt=""
                    initials={chatInitials(name)}
                    size={36}
                    className="shrink-0"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] text-wa-text truncate">{name}</span>
                    {phoneLabel && (
                      <span className="block text-[12px] text-wa-text-muted truncate">
                        {phoneLabel}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 flex flex-col items-end gap-0.5">
                    <span className="text-[20px] leading-none">{emoji}</span>
                    <span className="text-[11px] text-wa-text-muted">
                      {new Date(r.ts).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </span>
                </>
              );
              return (
                <li key={`${emoji}-${r.sender || i}-${r.ts}`}>
                  {openJid ? (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenContact?.(openJid);
                      }}
                      title={`View ${name}`}
                      className="w-full flex items-center gap-3 px-4 py-2 text-left hover:bg-wa-hover transition-colors"
                    >
                      {row}
                    </button>
                  ) : (
                    <div className="flex items-center gap-3 px-4 py-2">{row}</div>
                  )}
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}

function FirstUnreadSeparator() {
  return (
    <div className="flex justify-center my-3">
      <div className="px-3 py-1 rounded-md bg-status-online/15 border border-status-online/40 text-[12px] tracking-wide text-status-online font-semibold">
        New messages
      </div>
    </div>
  );
}

/**
 * WhatsApp's in-flight attachment tile: file-type badge, name, size, and a
 * cancel ring on the right whose stroke tracks real upload progress.
 *
 * It occupies the slot Open / Download use once the file exists somewhere
 * fetchable — offering those while the bytes are still leaving this machine
 * pointed at nothing. At 100% the browser has flushed the body but the backend
 * is still handing the file to WhatsApp, so the ring spins rather than parking
 * on a number that no longer moves.
 */
function UploadingTile({
  m,
  pct,
  size,
  onCancel,
}: {
  m: Message;
  pct: number;
  size: number;
  onCancel?: () => void;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const done = clamped >= 100;
  const name = m.filename || "Attachment";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 4) : "";
  const R = 15;
  const C = 2 * Math.PI * R;
  return (
    <div className="flex items-center gap-3 p-2.5 mb-1 bg-wa-panel light:bg-[var(--wa-quote-bg)] w-[300px] max-w-full rounded-md">
      <DocIcon filename={name} />
      <div className="min-w-0 flex-1">
        <div className="text-[14px] leading-snug text-wa-text break-words line-clamp-2">
          {name}
        </div>
        <div className="mt-0.5 text-[12px] text-wa-text-muted tabular-nums">
          {[ext, formatBytes(size)].filter(Boolean).join(" • ")}
        </div>
      </div>
      <button
        type="button"
        onClick={onCancel}
        title={done ? "Sending…" : `Uploading ${clamped}% — click to cancel`}
        aria-label={done ? "Sending" : `Cancel upload, ${clamped} percent done`}
        className="relative w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-full hover:bg-wa-hover transition-colors"
      >
        <svg
          width="36"
          height="36"
          viewBox="0 0 36 36"
          className={clsx(
            "absolute inset-0",
            done ? "animate-spin" : "-rotate-90"
          )}
        >
          <circle
            cx="18"
            cy="18"
            r={R}
            fill="none"
            strokeWidth="2"
            className="stroke-wa-divider"
          />
          <circle
            cx="18"
            cy="18"
            r={R}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            className="stroke-wa-text-muted transition-[stroke-dashoffset] duration-200"
            strokeDasharray={C}
            strokeDashoffset={done ? C * 0.75 : C * (1 - clamped / 100)}
          />
        </svg>
        <X size={15} className="text-wa-text-muted relative" />
      </button>
    </div>
  );
}

function MediaSlot({
  sessionId,
  m,
  me,
  upload,
  onCancelUpload,
}: {
  sessionId: string;
  m: Message;
  me: boolean;
  upload?: { pct: number; size: number };
  onCancelUpload?: () => void;
}) {
  const [loaded, setLoaded] = useState(false);

  if (m.type === "text") return null;

  // Still uploading: an optimistic outgoing row has mediaDownloaded=false, so
  // without this it fell through to the "not cached yet" branch and offered
  // Open / Download for bytes that exist only on this machine. Show the
  // transfer state in that row instead — the buttons come back once the send
  // resolves and the real message replaces the optimistic one.
  if (upload) {
    return (
      <UploadingTile
        m={m}
        pct={upload.pct}
        size={upload.size}
        onCancel={onCancelUpload}
      />
    );
  }

  const hasCached = !!m.mediaUrl && m.mediaDownloaded !== false;
  if (hasCached) return <CachedMedia m={m} me={me} />;

  // Not cached on disk yet (outgoing sends, older / TTL-expired media). Like
  // WhatsApp's auto-download, photos and stickers load straight away through
  // the on-demand route (which caches them server-side), the same way album
  // tiles do; documents and voice notes fetch only when opened or played; a
  // video waits behind WhatsApp's play button.
  const lazy = lazyMediaUrl(sessionId, m.chatId, m.id);
  if (m.type === "video" && !loaded) {
    return (
      <button
        type="button"
        onClick={() => setLoaded(true)}
        className="relative mb-1 flex h-[180px] w-[260px] max-w-full items-center justify-center rounded-md bg-black/80"
        title="Play video"
        aria-label="Play video"
      >
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white shadow-lg">
          <Play size={22} className="ml-0.5 fill-current" />
        </span>
        <span className="absolute bottom-1.5 left-2 flex items-center gap-1 text-[11px] text-white/90">
          <Film size={12} /> Video
        </span>
      </button>
    );
  }
  return <InlineMedia m={m} src={lazy} lazy />;
}

// Renders a downloaded/served media URL inline by type. Shared by CachedMedia
// (disk-cached `/media/...` URL) and the tap-to-load lazy path so the per-type
// markup lives in exactly one place.
function InlineMedia({ m, src, lazy = false }: { m: Message; src: string; lazy?: boolean }) {
  if (m.type === "image") return <ImageMedia src={src} m={m} />;
  if (m.type === "sticker") return <StickerMedia src={src} m={m} />;
  if (m.type === "video") return <VideoMedia src={src} m={m} />;
  if (m.type === "audio") {
    // Width matches the document tile (260px) so a chat with mixed audio +
    // doc messages renders consistent column edges. No background here —
    // the outer bubble already supplies the visual container; nesting a
    // second `bg-wa-panel rounded-md` was creating a double-bubble look.
    return (
      <div className="mb-1 flex items-center gap-2 w-[260px] max-w-full">
        <audio
          src={src}
          controls
          // A not-yet-cached voice note downloads only when played.
          preload={lazy ? "none" : "metadata"}
          className="flex-1 min-w-0"
        />
        {typeof m.durationSeconds === "number" && m.durationSeconds > 0 && (
          <span className="text-[11px] text-wa-text-muted tabular-nums shrink-0">
            {formatAudioDuration(m.durationSeconds)}
          </span>
        )}
      </div>
    );
  }
  // document + any unknown type → clickable WhatsApp-style file tile. Clicking
  // the name or "Open" views the file inline in a new tab (the /media route
  // serves an inline content-type, so the browser renders PDFs); "Download"
  // forces a save. Never a raw "Unsupported media type" label.
  const ext = String(m.filename || "").split(".").pop() || "";
  const kind = ext && ext.length <= 5 ? ext.toUpperCase() : "FILE";
  // A sent or received document: WhatsApp's tile (type icon, name, "KIND •
  // size", download arrow). `lazy` = not on our disk yet; see DocumentTile.
  return <DocumentTile m={m} src={src} kind={kind} lazy={lazy} />;
}

/** Human-readable byte count, WhatsApp-style ("70 kB", "1.4 MB"). */
function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} kB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

// File-type colour for the document icon. Brand-ish colours rather than
// theme tokens, deliberately: the point is instant recognition of the FILE
// KIND, and that association (red = PDF, green = spreadsheet) must not invert
// with the UI theme the way a semantic token would. Tailwind palette classes,
// so still no raw hex in the component. `mark` is the letter WhatsApp prints
// on the page (X = spreadsheet, W = Word, P = slides); else the extension.
const DOC_KIND: Record<string, { color: string; mark?: string }> = {
  pdf: { color: "text-red-600", mark: "PDF" },
  doc: { color: "text-blue-600", mark: "W" },
  docx: { color: "text-blue-600", mark: "W" },
  xls: { color: "text-green-600", mark: "X" },
  xlsx: { color: "text-green-600", mark: "X" },
  csv: { color: "text-green-600", mark: "X" },
  ppt: { color: "text-orange-600", mark: "P" },
  pptx: { color: "text-orange-600", mark: "P" },
  zip: { color: "text-amber-600" },
  rar: { color: "text-amber-600" },
  apk: { color: "text-emerald-600" },
  exe: { color: "text-purple-600" },
  txt: { color: "text-slate-500" },
  json: { color: "text-slate-500" },
  xml: { color: "text-slate-500" },
  html: { color: "text-slate-500" },
};

/**
 * WhatsApp's document icon: a page with a folded corner in the file kind's
 * colour, its letter (X / W / P / PDF) or short extension printed on it.
 * Shared by the sent/received tile and the in-flight upload tile.
 */
function DocIcon({ filename }: { filename: string }) {
  const ext = (String(filename).split(".").pop() || "").toLowerCase();
  const known = filename.includes(".") ? DOC_KIND[ext] : undefined;
  const mark = known?.mark ?? (ext && ext.length <= 4 && filename.includes(".") ? ext.toUpperCase() : "");
  return (
    <span className={clsx("relative shrink-0 w-[30px] h-[38px]", known?.color ?? "text-slate-500")} aria-hidden="true">
      <svg viewBox="0 0 30 38" className="absolute inset-0 w-full h-full">
        <path d="M4 0h15l11 11v23a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4z" fill="currentColor" />
        <path d="M19 0l11 11h-7a4 4 0 0 1-4-4V0z" fill="white" fillOpacity="0.35" />
      </svg>
      {mark && (
        <span
          className={clsx(
            "absolute inset-x-0 bottom-[7px] text-center font-bold text-white leading-none",
            mark.length > 2 ? "text-[8px] tracking-tight" : "text-[13px]"
          )}
        >
          {mark}
        </span>
      )}
    </span>
  );
}

function DocumentTile({
  m,
  src,
  kind,
  lazy,
}: {
  m: Message;
  src: string;
  kind: string;
  /** The file isn't cached on our disk: `src` is the on-demand route. */
  lazy: boolean;
}) {
  // Size is not persisted on the message row, so read it from the response
  // headers of the file we already serve: a HEAD costs no body bytes and the
  // /media route is the same auth-gated origin, so the session cookie rides
  // along. Only for a file already on our disk: on the on-demand route a HEAD
  // would make the server fetch the document from WhatsApp just to label it
  // (documents download only when opened), and a failed fetch answers with a
  // JSON error whose length used to show as the size ("33 B"). So only an OK,
  // non-JSON answer counts; otherwise the line shows just the kind.
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    if (lazy) return;
    let alive = true;
    fetch(src, { method: "HEAD", credentials: "include" })
      .then((r) => {
        if (!r.ok || (r.headers.get("content-type") || "").includes("json")) return;
        const len = Number(r.headers.get("content-length"));
        if (alive && Number.isFinite(len) && len > 0) setSize(len);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [src, lazy]);

  const sizeLabel = size ? formatFileSize(size) : "";

  // Download-only, like WhatsApp: no "Open" for documents (only photos and
  // videos get the inline viewer). The DOWNLOAD CIRCLE is the only click
  // target — the tile itself is inert. Making the whole row a link meant a tap
  // anywhere (including on the filename you were just reading) fired a save,
  // with no way to interact with the tile without downloading it.
  return (
    <div className="flex items-center gap-3 p-2.5 mb-1 bg-wa-panel light:bg-[var(--wa-quote-bg)] w-[300px] max-w-full rounded-md">
      <DocIcon filename={m.filename || ""} />
      <div className="min-w-0 flex-1">
        {/* Two-line clamp, not truncate: a long filename's tail (the date, the
            extension) is what tells two exports apart, so showing a second
            line beats "MT5_Accounts_Today_…". */}
        <div
          className="text-[14px] leading-snug text-wa-text line-clamp-2 break-all"
          title={m.filename || "Document"}
        >
          {m.filename || (m.type === "document" ? "Document" : "Attachment")}
        </div>
        {/* WhatsApp's order: kind first, then size ("XLSX • 33 kB"). */}
        <div className="mt-0.5 text-[12px] text-wa-text-muted">
          {sizeLabel ? `${kind} • ${sizeLabel}` : kind}
        </div>
      </div>
      {/* Circular download button, WhatsApp's affordance. A real <a download>
          rather than a scripted click, so the browser's own save path (and
          right-click → Save link as) keeps working. It points at the
          attachment URL (?download=1) so the Android app's WebView hands it to
          the download manager under the real filename. */}
      <a
        href={lazyMediaUrl("", m.chatId, m.id, true)}
        download={m.filename || ""}
        title="Download"
        aria-label={`Download ${m.filename || "document"}`}
        className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-wa-text-muted hover:text-wa-text hover:bg-wa-hover transition-colors"
      >
        <Download size={22} strokeWidth={1.75} />
      </a>
    </div>
  );
}

/**
 * WhatsApp-style "Delete message?" dialog.
 *
 * Replaces a window.prompt() that asked the user to type "1" or "2". One
 * button per outcome, so there is nothing to mistype and the destructive
 * option is visually distinct from the reversible one.
 *
 * "Delete for everyone" is offered only when the caller says it applies (your
 * own message, or an admin). Inbound messages can never be revoked — that is
 * WhatsApp protocol, not a policy choice here — and the backend Baileys call
 * no-ops on an inbound id even if it were somehow requested.
 */
function DeleteMessageDialog({
  canDeleteForEveryone,
  onCancel,
  onConfirm,
}: {
  canDeleteForEveryone: boolean;
  onCancel: () => void;
  onConfirm: (scope: "me" | "everyone") => void;
}) {
  // Esc closes the DIALOG, not the chat. The widget's window-level Esc handler
  // treats an unclaimed Escape as "go back", so this must mark it consumed —
  // same contract the emoji picker follows.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="wa-delete-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[420px] rounded-lg bg-wa-panel shadow-2xl p-5 animate-[wa-menu-in_120ms_ease-out]"
      >
        <h2
          id="wa-delete-title"
          className="text-[16px] font-medium text-wa-text mb-5"
        >
          Delete message?
        </h2>
        {/* Right-aligned, least-destructive first — matching WhatsApp Web's
            own ordering so muscle memory carries over. */}
        <div className="flex flex-col items-stretch gap-1 sm:flex-row sm:justify-end sm:items-center sm:gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded text-[14px] font-medium text-wa-text-muted hover:bg-wa-hover transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm("me")}
            className="px-4 py-2 rounded text-[14px] font-medium text-status-online hover:bg-wa-hover transition-colors"
          >
            Delete for me
          </button>
          {canDeleteForEveryone && (
            <button
              type="button"
              onClick={() => onConfirm("everyone")}
              className="px-4 py-2 rounded text-[14px] font-medium text-red-500 hover:bg-wa-hover transition-colors"
            >
              Delete for everyone
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ImageMedia({ src, m }: { src: string; m: Message }) {
  const viewer = useMediaViewer();
  // WhatsApp shows a fixed grey tile with a spinning ring while a photo
  // downloads, and a download circle to try again when it fails, instead of
  // a collapsed or broken <img>. `attempt` busts the browser's cached failure.
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  // Right after your own send the photo can be asked for a moment before
  // WhatsApp's copy is stored on the server, so a failure is retried twice
  // (after 1.5 s, then 3 s) behind the spinner before the retry circle shows.
  const autoRetries = useRef(0);
  if (state === "error") {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          autoRetries.current = 0;
          setState("loading");
          setAttempt((a) => a + 1);
        }}
        className="mb-1 flex h-[200px] w-[260px] max-w-full flex-col items-center justify-center gap-2 rounded-md bg-black/10 text-wa-text-muted"
        title="Download photo"
      >
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/40 text-white">
          <Download size={22} />
        </span>
        <span className="text-[12.5px]">Photo not loaded · tap to retry</span>
      </button>
    );
  }
  const url = attempt ? `${src}${src.includes("?") ? "&" : "?"}r=${attempt}` : src;
  return (
    <div
      className={clsx(
        "relative mb-1",
        state === "loading" && "h-[260px] w-[260px] max-w-full rounded-md bg-black/10"
      )}
    >
      {state === "loading" && (
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="h-11 w-11 rounded-full border-[3px] border-white/80 border-t-transparent animate-spin" />
        </span>
      )}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={url}
        alt=""
        loading="lazy"
        onLoad={() => setState("ok")}
        onError={() => {
          if (autoRetries.current < 2) {
            autoRetries.current += 1;
            window.setTimeout(() => setAttempt((a) => a + 1), 1500 * autoRetries.current);
          } else {
            setState("error");
          }
        }}
        onClick={() => viewer?.open(m)}
        // `block` so caption + time flow below, not next to the image baseline.
        // max-h-80 caps a portrait shot; max-w-full lets the bubble's own
        // max-w (~400px) drive the landscape upper bound. h-auto/w-auto keep
        // the natural aspect ratio inside those clamps.
        className={clsx(
          "block rounded-md h-auto w-auto max-h-80 max-w-full object-contain cursor-pointer",
          state === "loading" && "absolute inset-0 opacity-0"
        )}
      />
    </div>
  );
}

function StickerMedia({ src, m }: { src: string; m: Message }) {
  const viewer = useMediaViewer();
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt="sticker"
      loading="lazy"
      onClick={() => viewer?.open(m)}
      className="block mb-1 h-32 w-32 object-contain cursor-pointer"
    />
  );
}

// Inline-bubble video preview. Renders the first frame as a static
// thumbnail (preload="metadata" + muted) with a centered play-icon
// overlay; click anywhere on the thumbnail opens the message in the
// shared MediaViewer modal, mirroring ImageMedia. The <video> element
// itself has `pointer-events-none` so it doesn't intercept clicks
// before they reach the wrapper, and `controls` is intentionally
// omitted — full playback happens inside the viewer (which already
// renders `<video autoPlay controls>` for type === "video").
function VideoMedia({ src, m }: { src: string; m: Message }) {
  const viewer = useMediaViewer();
  return (
    <div
      onClick={() => viewer?.open(m)}
      className="relative inline-block mb-1 cursor-pointer rounded-md overflow-hidden"
    >
      <video
        src={src}
        preload="metadata"
        playsInline
        muted
        className="block h-auto w-auto max-h-80 max-w-full bg-black pointer-events-none"
      />
      <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
        <div className="bg-black/60 rounded-full w-12 h-12 flex items-center justify-center shadow-lg">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="white" aria-hidden="true">
            <path d="M8 5v14l11-7z" />
          </svg>
        </div>
      </div>
    </div>
  );
}

function CachedMedia({ m, me }: { m: Message; me: boolean }) {
  void me;
  return <InlineMedia m={m} src={mediaUrl(m.mediaUrl)} />;
}

function formatAudioDuration(secs: number): string {
  if (!secs || secs < 0) return "0:00";
  const s = Math.round(secs);
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${mm}:${ss.toString().padStart(2, "0")}`;
}

// Ephemeral row above the composer. Renders nothing when no other agents
// are typing — the chat panel reclaims the vertical space. Hidden behind a
// `users.length === 0` guard rather than CSS visibility so it doesn't take
// any layout height while idle.
function TypingIndicatorRow({
  users,
}: {
  users: { userId: number; userName: string; until: number }[];
}) {
  if (users.length === 0) return null;
  const label = formatTypingLabel(users);
  return (
    <div
      aria-live="polite"
      className="px-4 sm:px-6 pt-1 pb-0.5 wa-chat-bg text-[12px] text-wa-text-muted flex items-center gap-2 select-none"
    >
      <span className="inline-flex items-center gap-0.5" aria-hidden>
        <Dot delay="0ms" />
        <Dot delay="150ms" />
        <Dot delay="300ms" />
      </span>
      <span className="truncate">{label}</span>
    </div>
  );
}

/**
 * The contacts' typing bubbles, rendered at the tail of the message list —
 * WhatsApp's three bouncing dots on the incoming side, labelled with who.
 *
 * Renders ONE bubble PER typing participant (capped at MAX_TYPING_BUBBLES, with
 * a "+N more" line beyond that) so a busy group shows everyone at once instead
 * of only whoever happened to arrive first.
 *
 * Distinct from TypingIndicatorRow, which sits above the composer and reports
 * TEAMMATES typing in the shared inbox. Both can be visible at once and mean
 * different things, so they deliberately do not share a surface.
 */
const MAX_TYPING_BUBBLES = 3;

function WaTypingBubble({
  entries,
  isGroup,
  memberByDigits,
  senderNameByDigits,
  chatName,
}: {
  entries?: WaTypingEntry[];
  isGroup: boolean;
  memberByDigits?: Map<string, string>;
  senderNameByDigits?: Map<string, string>;
  chatName?: string | null;
}) {
  if (!entries || entries.length === 0) return null;

  const nameFor = (e: WaTypingEntry) => {
    const jid = e.participant || "";
    const digits = jid.split("@")[0]?.split(":")[0] || "";
    // A `<digits>@lid` alias is NOT a phone number — running it through
    // formatPhoneNumber produced a plausible-looking but entirely fictional
    // "+269 3803 8238 8364". Only format digits that came from a real PN JID.
    const isPn = jid.endsWith("@s.whatsapp.net");
    return (
      e.name ||
      memberByDigits?.get(digits) ||
      senderNameByDigits?.get(digits) ||
      (!isGroup ? chatName : null) ||
      (isPn && digits ? formatPhoneNumber(digits) : null) ||
      "Someone"
    );
  };

  const shown = entries.slice(0, MAX_TYPING_BUBBLES);
  const extra = entries.length - shown.length;

  return (
    <div aria-live="polite">
      {shown.map((e) => {
        const who = nameFor(e);
        return (
          <div key={e.participant} className="flex justify-start mb-1">
            <div className="bg-wa-in rounded-lg px-3 py-2 max-w-[85%] shadow-sm">
              <div className="text-[12px] font-medium text-text-accent mb-0.5 truncate">
                {who}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="inline-flex items-center gap-0.5" aria-hidden>
                  <Dot delay="0ms" />
                  <Dot delay="150ms" />
                  <Dot delay="300ms" />
                </span>
                <span className="sr-only">
                  {`${who} is ${e.recording ? "recording audio" : "typing"}`}
                </span>
                {e.recording ? (
                  <span className="text-[11px] text-wa-text-muted">
                    recording…
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
      {extra > 0 ? (
        <div className="flex justify-start mb-1">
          <span className="text-[11px] text-wa-text-muted px-1">
            +{extra} more typing…
          </span>
        </div>
      ) : null}
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="inline-block w-1 h-1 rounded-full bg-wa-text-muted animate-bounce"
      style={{ animationDelay: delay, animationDuration: "900ms" }}
    />
  );
}

// ---- WhatsApp-style photo album (grouped media) --------------------------
// A run of consecutive captionless image/video messages from the same sender
// renders as ONE grid bubble (1/2/3/4 tiles, "+N" on the 4th when there are
// more), mirroring WhatsApp. Baileys already delivers an album as N separate
// media rows (plus a filtered-out "[album × N]" stub), and our own multi-file
// paste sends one message per file — so both collapse into this grid with no
// backend change. Captioned or optimistic (local-*) media stay individual.
const ALBUM_GAP_MS = 60_000;

function isAlbumMedia(m: Message): boolean {
  if (m.type !== "image" && m.type !== "video") return false;
  if (m.text && m.text.trim()) return false; // a caption → its own bubble
  if (m.deletedForEveryoneAt) return false; // deleted placeholder, not a tile
  if (m.quoted) return false; // reply context — keep the quoted block
  if (m.reactions && m.reactions.length > 0) return false; // keep reactions visible
  if (m.isForwarded) return false; // keep the "↪ Forwarded" label
  if (m.failed) return false; // failed send needs its retry affordance
  if (String(m.id).startsWith("local-")) return false; // optimistic, no URL yet
  return true;
}

function albumAdjacent(a: Message, b: Message): boolean {
  return (
    a.fromMe === b.fromMe &&
    !shouldShowDateSeparator(b, a) &&
    Math.abs(Number(b.ts) - Number(a.ts)) < ALBUM_GAP_MS
  );
}

// The full album run (length >= 2) that arr[i] belongs to, else null.
function getAlbumRun(arr: Message[], i: number): Message[] | null {
  if (!isAlbumMedia(arr[i])) return null;
  let s = i;
  while (s > 0 && isAlbumMedia(arr[s - 1]) && albumAdjacent(arr[s - 1], arr[s])) s--;
  let e = i;
  while (
    e < arr.length - 1 &&
    isAlbumMedia(arr[e + 1]) &&
    albumAdjacent(arr[e], arr[e + 1])
  )
    e++;
  return e - s + 1 >= 2 ? arr.slice(s, e + 1) : null;
}

function albumTileSrc(sessionId: string, m: Message): string {
  return m.mediaUrl && m.mediaDownloaded !== false
    ? mediaUrl(m.mediaUrl)
    : lazyMediaUrl(sessionId, m.chatId, m.id);
}

function AlbumBubble({
  items,
  me,
  grouped,
  sessionId,
  indent = false,
}: {
  items: Message[];
  me: boolean;
  grouped: boolean;
  sessionId: string;
  /** Incoming in a group: line up with the bubbles beside the avatar gutter. */
  indent?: boolean;
}) {
  const n = items.length;
  const tiles = items.slice(0, 4);
  const extra = n - 4;
  return (
    <div
      className={clsx(
        "flex px-1 sm:px-2",
        me ? "justify-end" : "justify-start",
        grouped ? "mt-0.5" : "mt-2",
        indent && "ml-[34px]"
      )}
    >
      <div className="grid grid-cols-2 gap-0.5 w-full max-w-[320px] rounded-lg overflow-hidden">
        {tiles.map((m, idx) => (
          <AlbumTile
            key={m.id}
            m={m}
            me={me}
            sessionId={sessionId}
            wide={n === 3 && idx === 0}
            plus={idx === 3 && extra > 0 ? extra : null}
          />
        ))}
      </div>
    </div>
  );
}

// One album grid tile — its own component so a failed media load (TTL-expired
// / uncached media the lazy fetch can't recover) degrades to a placeholder
// instead of a broken <img>, and doesn't force per-tile state up into the grid.
function AlbumTile({
  m,
  me,
  sessionId,
  wide,
  plus,
}: {
  m: Message;
  me: boolean;
  sessionId: string;
  wide: boolean;
  plus: number | null;
}) {
  const viewer = useMediaViewer();
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      onClick={() => viewer?.open(m)}
      className={clsx(
        "relative block overflow-hidden bg-black/10",
        wide ? "col-span-2 aspect-[16/9]" : "aspect-square"
      )}
    >
      {failed ? (
        <div className="h-full w-full flex items-center justify-center bg-black/30 text-white/70">
          <ImageIcon size={26} />
        </div>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={albumTileSrc(sessionId, m)}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      )}
      {plus != null && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-white text-2xl font-semibold">
          +{plus}
        </div>
      )}
      <span className="absolute bottom-1 right-1 flex items-center gap-0.5 rounded bg-black/45 px-1.5 py-0.5 text-[10px] text-white">
        {formatMessageTime(m.ts)}
        <StatusTick status={m.status} me={me} />
      </span>
    </button>
  );
}
