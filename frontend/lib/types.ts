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
   * Cached profile picture URL (`/media/avatars/...`). Null when the
   * contact/group has no picture or the fetch hasn't landed yet.
   * Frontend falls back to initials in either case.
   */
  avatarUrl?: string | null;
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
  ts: number;
  type: "text" | "image" | "video" | "document" | "audio" | "sticker";
  text?: string;
  mediaUrl?: string | null;
  mimetype?: string | null;
  filename?: string | null;
  preview?: string;
  status?: number;
  mediaDownloaded?: boolean;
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
