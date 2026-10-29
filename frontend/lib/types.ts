export type ChatTag = {
  id: number;
  name: string;
  color: string;
};

export type ChatStatus = "open" | "in_progress" | "resolved" | "closed";

export type Chat = {
  id: string;
  name: string;
  isGroup?: boolean;
  unread?: number;
  lastMessage?: string;
  lastTs?: number;
  lastFromMe?: boolean;
  lastStatus?: number;
  lastMsgId?: string;
  /**
   * Highest ts the active user has read up to (advanced by
   * /api/wa/company/read). Drives the first-unread marker in ChatPanel.
   */
  lastReadTs?: number;
  /**
   * Cached profile picture URL (`/media/avatars/...`). Null when the
   * contact/group has no picture or the fetch hasn't landed yet.
   * Frontend falls back to initials in either case.
   */
  avatarUrl?: string | null;
  // Phase 2A — support-CRM fields.
  status?: ChatStatus;
  claimedByUserId?: number | null;
  claimedByName?: string | null;
  claimedAt?: number | null;
  resolvedAt?: number | null;
  tags?: ChatTag[];
  /**
   * Chat-list preview metadata (server-resolved). lastSenderName drives the
   * "Sender: text" prefix on group rows; lastMentions resolves "@<digits>"
   * tokens in the preview body to contact names. Both optional/back-compat.
   */
  lastSenderName?: string | null;
  lastMentions?: Array<{
    digits: string;
    jid: string;
    name: string | null;
    phone: string | null;
  }>;
};

export type QuotedRef = {
  id: string;
  chatId: string | null;
  sender: string | null;
  senderName?: string | null;
  preview: string;
  type: string;
  /**
   * Mentions resolved out of `preview` text by the server (same shape as
   * Message.mentions). Lets QuotedBlock render "@<Name>" rather than
   * "@<digits>" in quoted-reply snippets. Optional/back-compat.
   */
  mentions?: Array<{
    digits: string;
    jid: string;
    name: string | null;
    phone: string | null;
  }>;
};

export type Reaction = {
  emoji: string;
  sender: string | null;
  ts: number;
};

export type Message = {
  id: string;
  chatId: string;
  fromMe: boolean;
  sender?: string;
  pushName?: string;
  senderName?: string;
  senderRole?: string;
  senderId?: number;
  /**
   * Per-participant avatar (group bubble label). Null on outbound rows
   * and on participants whose avatar fetch hasn't landed yet.
   */
  senderAvatarUrl?: string | null;
  /**
   * True when the contact row carries a real saved field (custom_name,
   * saved name, verified_name, or notify). Distinguishes "saved Rahul"
   * from "WhatsApp said Rahul" — used by the group bubble to render the
   * clean form vs the "+phone ~name" unsaved form. Backend sets this in
   * `getMessages` SELECT (see Issue #4 fix).
   */
  senderIsSaved?: boolean;
  ts: number;
  type: "text" | "image" | "video" | "document" | "audio" | "sticker";
  text?: string;
  mediaUrl?: string | null;
  mimetype?: string | null;
  filename?: string | null;
  preview?: string;
  status?: number;
  /**
   * True when an outbound send permanently failed (outbox retry budget
   * exhausted, backend stamped send_failed_at). Drives the failed StatusTick
   * + retry affordance. Absent/false for inbound, in-flight, and sent rows.
   */
  failed?: boolean;
  mediaDownloaded?: boolean;
  /** Voice/audio length in seconds (Baileys audioMessage.seconds). */
  durationSeconds?: number | null;
  /**
   * Inbound reactions on this message, keyed by sender (one reaction per
   * sender — WhatsApp protocol).
   */
  reactions?: Reaction[];
  /**
   * Denormalized snapshot of the message being replied to (Baileys
   * contextInfo.quotedMessage). Null when the row is not a reply.
   */
  quoted?: QuotedRef | null;
  /**
   * Each "@<digits>" token in `text` resolved (server-side) against the
   * contacts table. Lets the UI render the mention chip with a real
   * contact name in place of the raw 15-digit LID. Empty array when no
   * token matched a known contact. Populated by both REST (getMessages)
   * and live socket emits.
   */
  mentions?: Array<{
    digits: string;
    jid: string;
    name: string | null;
    phone: string | null;
  }>;
  /**
   * Server timestamp (ms) of a delete-for-everyone revoke. When set, the
   * bubble renders as "This message was deleted" regardless of `text`.
   */
  deletedForEveryoneAt?: number | null;
  /**
   * user_ids that have delete-for-me'd this row. When the active user's
   * id is in this list, the row is filtered out of the active chat view.
   */
  deletedForUserIds?: number[];
  /**
   * True when Baileys stamped contextInfo.isForwarded on the inner
   * message proto. Drives the "↪ Forwarded" header in the bubble.
   * Always present on live socket emits; on REST refetch it survives for
   * text and outgoing-media rows (raw_message preserved) but is lost for
   * inbound-media rows once eager-download has nulled raw_message.
   */
  isForwarded?: boolean;
  /**
   * Server timestamp (ms) of the most recent WhatsApp protocol MESSAGE_EDIT
   * applied to this row. Set by backend `applyMessageEdit`; emitted on
   * `message-update` socket events. Drives the WhatsApp-Web-style
   * "edited" tag next to the time. Null/absent for never-edited rows.
   */
  editedAt?: number | null;
};

export type Role = "admin" | "operator" | "viewer";

export type EmploymentStatus = "active" | "on_leave" | "terminated";

export type Employee = {
  id: number;
  user_id: number;
  username: string;
  role: Role;
  user_enabled: boolean;
  name: string;
  email: string;
  phone: string | null;
  job_title: string | null;
  department_id: number | null;
  department_name: string | null;
  manager_id: number | null;
  manager_name: string | null;
  /** Custom Employees-page role (hr_roles); not the portal access `role`. */
  role_id: number | null;
  role_name: string | null;
  role_color: EmployeeRoleColor | null;
  employment_status: EmploymentStatus;
  joining_date: number | null;
  photo_url: string | null;
  bio: string | null;
  created_at: number;
  updated_at: number;
  terminated_at: number | null;
};

export type EmployeePage = {
  items: Employee[];
  page: number;
  page_size: number;
  total: number;
};

export type Department = {
  id: number;
  name: string;
  archived: boolean;
  created_at: number;
  archived_at: number | null;
  active_employee_count: number;
};

export type EmployeeRoleColor = "gray" | "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink";

/** A custom role defined on the Employees page (`/api/employees/roles`). */
export type EmployeeRole = {
  id: number;
  name: string;
  description: string | null;
  color: EmployeeRoleColor | null;
  created_at: number;
  created_by: number | null;
  /** Employees (terminated included) a delete would unassign. */
  employee_count: number;
};

export type AuthUser = {
  id: number;
  username: string;
  role: Role;
  enabled: boolean;
  must_change_password: boolean;
  created_at: number;
  last_login_at: number | null;
  disabled_at: number | null;
};
