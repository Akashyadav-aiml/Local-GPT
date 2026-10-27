"use client";

/**
 * Activity — admin-only audit feed for Credentials: who viewed, revealed,
 * copied or changed which credential, and every vault sign-in. Newest first,
 * 50 at a time.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  Activity,
  AlertTriangle,
  Copy,
  Eye,
  FileLock2,
  FilePlus2,
  FolderPen,
  KeyRound,
  Loader2,
  Lock,
  LockOpen,
  Pencil,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  UserCog,
  type LucideIcon,
} from "lucide-react";
import { useVault } from "@/components/credentials/VaultProvider";
import { secondaryButton, textInput } from "@/components/credentials/Modal";
import {
  ACTIVITY_ACTIONS,
  listActivity,
  listActivityUsers,
  listVaultAccess,
  type ActivityAction,
  type ActivityItem,
} from "@/lib/credentials";

type Tone = "muted" | "accent" | "bad" | "ok";

const ACTION: Record<ActivityAction, { label: string; icon: LucideIcon; tone: Tone }> = {
  view: { label: "Viewed", icon: Eye, tone: "muted" },
  reveal: { label: "Revealed", icon: Eye, tone: "accent" },
  copy: { label: "Copied", icon: Copy, tone: "accent" },
  create: { label: "Added credential", icon: FilePlus2, tone: "ok" },
  update: { label: "Edited credential", icon: Pencil, tone: "muted" },
  delete: { label: "Deleted credential", icon: Trash2, tone: "bad" },
  restore: { label: "Restored credential", icon: RotateCcw, tone: "ok" },
  project_create: { label: "Created project", icon: FolderPen, tone: "ok" },
  project_update: { label: "Edited project", icon: FolderPen, tone: "muted" },
  project_delete: { label: "Deleted project", icon: Trash2, tone: "bad" },
  project_restore: { label: "Restored project", icon: RotateCcw, tone: "ok" },
  vault_unlock: { label: "Unlocked vault", icon: LockOpen, tone: "ok" },
  vault_failed: { label: "Failed sign-in", icon: ShieldAlert, tone: "bad" },
  vault_enroll: { label: "Set up authenticator", icon: QrCode, tone: "ok" },
  vault_lock: { label: "Locked vault", icon: Lock, tone: "muted" },
  vault_account_create: { label: "Created vault login", icon: UserCog, tone: "muted" },
  vault_account_update: { label: "Changed vault login", icon: UserCog, tone: "muted" },
  vault_account_delete: { label: "Removed vault login", icon: UserCog, tone: "bad" },
  export: { label: "Downloaded PDF", icon: FileLock2, tone: "bad" },
};

const toneClass: Record<Tone, string> = {
  muted: "text-text-secondary bg-bg-elevated",
  accent: "text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)]",
  ok: "text-status-online bg-[color-mix(in_srgb,var(--status-online)_12%,transparent)]",
  bad: "text-status-offline bg-[color-mix(in_srgb,var(--status-offline)_12%,transparent)]",
};

const CHANGE_LABEL: Record<string, string> = {
  username: "username",
  password: "password",
  disabled: "disabled",
  enabled: "enabled",
  authenticator_reset: "authenticator reset",
  unlocked: "unlocked",
  export_granted: "PDF download allowed",
  export_revoked: "PDF download removed",
};

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" ? v : null);

/** One readable line about what the event touched. Never contains values. */
function describe(item: ActivityItem, names: Map<number, string>): string {
  const d = item.detail ?? {};
  const parts: string[] = [];
  if (item.credential) parts.push(item.credential.summary ?? `credential #${item.credential.id} (removed)`);
  if (item.project && !item.credential) parts.push(item.project.name ?? `project #${item.project.id}`);
  const field = str(d.fieldName);
  if (field) parts.push(`field “${field}”`);
  if (d.allFields === true) parts.push("all fields");
  if (item.action === "vault_failed") {
    parts.push(d.stage === "code" ? "wrong authenticator code" : "wrong username or password");
    const n = num(d.attempts);
    if (n) parts.push(`attempt ${n}`);
  }
  if (item.action.startsWith("vault_account_")) {
    const target = num(d.userId);
    if (target) parts.push(`for ${names.get(target) ?? `user #${target}`}`);
    if (Array.isArray(d.changes)) parts.push(d.changes.map((c) => CHANGE_LABEL[String(c)] ?? String(c)).join(", "));
  }
  if (item.action === "project_update") {
    const changed = Object.keys(d).filter((k) => k !== "name" || item.project?.name !== d.name);
    if (changed.length) parts.push(`changed ${changed.join(", ")}`);
  }
  if (item.action === "project_delete") {
    const n = num(d.credentialCount);
    if (n !== null) parts.push(`with ${n} ${n === 1 ? "credential" : "credentials"}`);
  }
  if (item.action === "export") {
    parts.push(d.scope === "project" ? "one project" : d.includeInactive === true ? "all projects incl. inactive" : "all active projects");
    const p = num(d.projectCount);
    const c = num(d.credentialCount);
    if (p !== null && c !== null) parts.push(`${p} ${p === 1 ? "project" : "projects"}, ${c} ${c === 1 ? "credential" : "credentials"}`);
  }
  if (item.action === "create" || item.action === "update") {
    const n = num(d.fieldCount);
    if (n !== null) parts.push(`${n} ${n === 1 ? "field" : "fields"}`);
  }
  return parts.join(" · ") || "—";
}

function relTime(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString();
}

export default function ActivityPage() {
  const isAdmin = useVault().status?.role === "admin";
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [action, setAction] = useState<ActivityAction | "">("");
  const [userId, setUserId] = useState<number | "">("");
  const [people, setPeople] = useState<{ id: number; username: string }[]>([]);
  const [names, setNames] = useState<Map<number, string>>(new Map());

  const query = useMemo(
    () => ({ action: action || undefined, userId: userId === "" ? undefined : userId }),
    [action, userId],
  );

  const load = useCallback(async () => {
    setItems(null);
    setError(null);
    try {
      const page = await listActivity(query);
      setItems(page.items);
      setNextBefore(page.nextBefore);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    }
  }, [query]);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
  }, [isAdmin, load]);

  useEffect(() => {
    if (!isAdmin) return;
    void listActivityUsers().then(setPeople).catch(() => {});
    void listVaultAccess()
      .then((rows) => setNames(new Map(rows.map((r) => [r.userId, r.portalUsername]))))
      .catch(() => {});
  }, [isAdmin]);

  async function loadMore() {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await listActivity({ ...query, before: nextBefore });
      setItems((cur) => [...(cur ?? []), ...page.items]);
      setNextBefore(page.nextBefore);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setLoadingMore(false);
    }
  }

  if (!isAdmin) {
    return (
      <Page>
        <Notice title="Admins only" body="Only admins can see Credentials activity." />
      </Page>
    );
  }

  return (
    <Page>
      <div className="flex items-end justify-between gap-3 flex-wrap mb-6">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Activity</h1>
          <p className="text-sm text-text-tertiary mt-1">Who viewed, copied or changed credentials, and every vault sign-in</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
          <select
            aria-label="Filter by action"
            value={action}
            onChange={(e) => {
              const v = e.target.value;
              setAction(ACTIVITY_ACTIONS.find((a) => a === v) ?? "");
            }}
            className={clsx(textInput, "w-full sm:w-52")}
          >
            <option value="">All actions</option>
            {ACTIVITY_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {ACTION[a].label}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by user"
            value={userId}
            onChange={(e) => setUserId(e.target.value ? Number(e.target.value) : "")}
            className={clsx(textInput, "w-full sm:w-44")}
          >
            <option value="">All users</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.username}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void load()} className={clsx(secondaryButton, "h-10")} aria-label="Refresh">
            <RefreshCw size={15} aria-hidden />
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-border-subtle bg-bg-surface p-6 flex flex-col items-center text-center gap-3">
          <AlertTriangle size={22} className="text-text-accent" aria-hidden />
          <p className="text-sm text-text-tertiary break-words">{error}</p>
          <button type="button" onClick={() => void load()} className={secondaryButton}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        </div>
      ) : !items ? (
        <ul className="space-y-2" aria-label="Loading">
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i} className="h-14 rounded-xl border border-border-subtle bg-bg-surface animate-pulse" />
          ))}
        </ul>
      ) : items.length === 0 ? (
        <Notice title="Nothing yet" body={action || userId ? "No events match these filters." : "Events appear here as people use Credentials."} />
      ) : (
        <div className="rounded-xl border border-border-subtle bg-bg-surface overflow-hidden">
          <div className="hidden md:grid grid-cols-[150px_150px_190px_1fr_120px] gap-4 px-5 py-2.5 border-b border-border-subtle text-[12px] font-medium uppercase tracking-eyebrow text-text-tertiary">
            <span>When</span>
            <span>User</span>
            <span>Action</span>
            <span>Details</span>
            <span>IP</span>
          </div>
          <ul className="divide-y divide-[var(--border-subtle)]">
            {items.map((item) => {
              const meta = ACTION[item.action] ?? { label: item.action, icon: Activity, tone: "muted" as const };
              const Icon = meta.icon;
              const target = item.project?.id;
              return (
                <li
                  key={item.id}
                  className="grid grid-cols-1 md:grid-cols-[150px_150px_190px_1fr_120px] gap-x-4 gap-y-1 px-5 py-3 text-sm"
                >
                  <span className="text-text-tertiary" title={new Date(item.at).toLocaleString()}>
                    {relTime(item.at)}
                  </span>
                  <span className="font-medium text-text-primary truncate">{item.user?.username ?? "—"}</span>
                  <span>
                    <span className={clsx("inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[13px] font-medium", toneClass[meta.tone])}>
                      <Icon size={14} aria-hidden /> {meta.label}
                    </span>
                  </span>
                  <span className="min-w-0 text-text-secondary break-words">
                    {target && item.project?.name ? (
                      <Link href={`/credentials/${target}`} className="hover:text-text-primary hover:underline">
                        {describe(item, names)}
                      </Link>
                    ) : (
                      describe(item, names)
                    )}
                    {item.credential && item.project?.name && (
                      <span className="text-text-tertiary"> · {item.project.name}</span>
                    )}
                  </span>
                  <span className="font-mono text-[13px] text-text-tertiary truncate">{item.ip ?? "—"}</span>
                </li>
              );
            })}
          </ul>
          {nextBefore && (
            <div className="px-5 py-3 border-t border-border-subtle flex justify-center">
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore} className={secondaryButton}>
                {loadingMore && <Loader2 size={14} className="animate-spin" aria-hidden />}
                Load older
              </button>
            </div>
          )}
        </div>
      )}
    </Page>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return <div className="max-w-6xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">{children}</div>;
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      <KeyRound size={24} className="text-text-tertiary" aria-hidden />
      <p className="text-sm font-semibold text-text-primary">{title}</p>
      <p className="text-[13px] text-text-tertiary">{body}</p>
    </div>
  );
}
