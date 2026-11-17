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
  History,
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
import { PageHeader, Panel } from "@/components/credentials/ui";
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
  view_version: { label: "Viewed old version", icon: History, tone: "accent" },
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
  otp_create: { label: "Added authenticator key", icon: KeyRound, tone: "ok" },
  otp_update: { label: "Edited authenticator key", icon: Pencil, tone: "muted" },
  otp_delete: { label: "Deleted authenticator key", icon: Trash2, tone: "bad" },
  otp_restore: { label: "Restored authenticator key", icon: RotateCcw, tone: "ok" },
  otp_view: { label: "Viewed authenticator codes", icon: Eye, tone: "accent" },
  otp_copy: { label: "Copied authenticator code", icon: Copy, tone: "accent" },
  // The key itself left (QR code + text): as serious as a PDF download.
  otp_share: { label: "Shared authenticator key", icon: QrCode, tone: "bad" },
  otp_section_create: { label: "Added authenticator section", icon: FolderPen, tone: "ok" },
  otp_section_update: { label: "Renamed authenticator section", icon: FolderPen, tone: "muted" },
  otp_section_delete: { label: "Deleted authenticator section", icon: Trash2, tone: "bad" },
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
  name: "name",
  account: "account",
  key: "setup key replaced",
  section: "section",
};

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" ? v : null);

/** One readable line about what the event touched. Never contains values. */
function describe(item: ActivityItem, names: Map<number, string>): string {
  const d = item.detail ?? {};
  const parts: string[] = [];
  if (item.credential) parts.push(item.credential.summary ?? `credential #${item.credential.id} (removed)`);
  if (item.project && !item.credential) parts.push(item.project.name ?? `project #${item.project.id}`);
  if (item.authenticator) parts.push(item.authenticator.name ?? str(d.name) ?? `key #${item.authenticator.id}`);
  if (item.action.startsWith("otp_section_")) {
    const prev = str(d.previousName);
    parts.push(prev ? `${prev} → ${str(d.name) ?? ""}` : str(d.name) ?? "section");
  }
  if (item.action === "otp_view") {
    const n = num(d.count);
    if (n !== null) parts.push(`${n} ${n === 1 ? "key" : "keys"}`);
  }
  if (item.action === "otp_update" && Array.isArray(d.changes)) {
    parts.push(d.changes.map((c) => CHANGE_LABEL[String(c)] ?? String(c)).join(", "));
  }
  const field = str(d.fieldName);
  if (field) parts.push(`field “${field}”`);
  if (d.allFields === true) parts.push("all fields");
  if ((item.action === "reveal" || item.action === "copy") && typeof d.versionId === "number") {
    parts.push("from an old version");
  }
  if (item.action === "vault_failed") {
    parts.push(
      d.stage === "code"
        ? "wrong authenticator code"
        : d.stage === "export_code"
          ? "wrong code for a PDF download"
          : d.stage === "delete_code"
            ? "wrong code for deleting a project"
            : "wrong username or password",
    );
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
  if (item.action === "view_version") {
    const at = num(d.replacedAt);
    if (at !== null) parts.push(`version replaced ${new Date(at).toLocaleString()}`);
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
        <Panel icon={<KeyRound size={22} />} title="Admins only" body="Only admins can see Credentials activity." />
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        eyebrow="Audit trail"
        title="Activity"
        subtitle="Who viewed, copied or changed credentials, and every vault sign-in."
        actions={
          <>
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
          <button type="button" onClick={() => void load()} className={clsx(secondaryButton, "w-10 !px-0")} aria-label="Refresh" title="Refresh">
            <RefreshCw size={15} aria-hidden />
          </button>
          </>
        }
      />

      {error ? (
        <Panel
          icon={<AlertTriangle size={22} className="text-text-accent" />}
          title="Couldn’t load activity"
          body={error}
          action={
            <button type="button" onClick={() => void load()} className={secondaryButton}>
              <RefreshCw size={14} aria-hidden /> Retry
            </button>
          }
        />
      ) : !items ? (
        <ul className="space-y-2" aria-label="Loading">
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i} className="h-14 rounded-2xl border border-border-subtle bg-bg-surface animate-pulse" />
          ))}
        </ul>
      ) : items.length === 0 ? (
        <Panel
          icon={<KeyRound size={22} />}
          title="Nothing yet"
          body={action || userId ? "No events match these filters." : "Events appear here as people use Credentials."}
        />
      ) : (
        <div className="rounded-2xl border border-border-subtle bg-bg-surface overflow-hidden">
          <div className="hidden md:grid grid-cols-[150px_160px_190px_1fr_120px] gap-4 px-5 py-3 border-b border-border-subtle bg-bg-elevated text-[11px] font-semibold uppercase tracking-[0.16em] text-text-secondary">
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
                  className="grid grid-cols-1 md:grid-cols-[150px_160px_190px_1fr_120px] md:items-center gap-x-4 gap-y-1.5 px-5 py-3.5 text-sm transition-colors hover:bg-bg-elevated"
                >
                  <span className="text-text-tertiary" title={new Date(item.at).toLocaleString()}>
                    {relTime(item.at)}
                  </span>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span
                      aria-hidden
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border-subtle bg-bg-elevated text-[11px] font-semibold uppercase text-text-secondary"
                    >
                      {(item.user?.username ?? "?").slice(0, 2)}
                    </span>
                    <span className="truncate font-semibold text-text-primary">{item.user?.username ?? "—"}</span>
                  </span>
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
  return <div className="max-w-6xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-10">{children}</div>;
}
