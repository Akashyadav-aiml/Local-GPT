"use client";

/**
 * Authenticator — the 2FA codes of shared company accounts, like a phone
 * authenticator app, grouped in sections (TFB, Centroid, Internal…). The page
 * opens on the section cards; a card opens that section's codes
 * (`?section=<id>`, or `?section=none` for accounts without one). Searching
 * on the cards view looks through every section.
 *
 * Every vault user sees every entry. The server keeps the setup keys and sends
 * only the current and next code, so the page refetches about once per period
 * (30 s), never while the tab is hidden, and switches to `next` on its own the
 * moment a code expires. Tap a code to copy it.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import {
  ArrowLeft,
  ChevronRight,
  FolderPlus,
  KeyRound,
  Loader2,
  MoreVertical,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import {
  AuthenticatorAddModal,
  AuthenticatorEditModal,
  type AddResult,
} from "@/components/credentials/AuthenticatorFormModal";
import { Modal, ghostButton, primaryButton, secondaryButton, textInput } from "@/components/credentials/Modal";
import { PageHeader, Panel } from "@/components/credentials/ui";
import { useVault } from "@/components/credentials/VaultProvider";
import { notify } from "@/lib/notify";
import {
  AUTHENTICATOR_LIMITS,
  CLIPBOARD_CLEAR_LABEL,
  apiErrorCode,
  apiErrorStatus,
  canAccessCredentials,
  copySecret,
  createAuthenticatorSection,
  deleteAuthenticator,
  deleteAuthenticatorSection,
  groupOtp,
  listAuthenticators,
  listDeletedAuthenticators,
  renameAuthenticatorSection,
  reportAuthenticatorCopy,
  restoreAuthenticator,
  updateAuthenticator,
  type AuthenticatorEntry,
  type AuthenticatorPatch,
  type AuthenticatorSection,
  type DeletedAuthenticator,
} from "@/lib/credentials";

type Load =
  | { kind: "loading" }
  | { kind: "ready"; items: AuthenticatorEntry[]; sections: AuthenticatorSection[]; skew: number }
  | { kind: "error"; message: string; status: number | undefined };

/** The open section: an id, or null for "No section". */
type Open = { id: number | null; name: string };

const PAGE_PATH = "/credentials/authenticator";
const NO_SECTION = "none";
/** Last seconds of a code: it turns red, like a phone authenticator. */
const WARN_SECONDS = 5;
/** Back off this long after a failed refresh before trying again. */
const RETRY_MS = 10_000;

/** What to show for an entry at server time `now`: the code, or `next` once it expired. */
function shown(e: AuthenticatorEntry, now: number): { code: string | null; left: number } {
  if (!e.code || e.expiresAt === null) return { code: null, left: 0 };
  const periodMs = e.period * 1000;
  if (now < e.expiresAt) return { code: e.code, left: Math.ceil((e.expiresAt - now) / 1000) };
  if (now < e.expiresAt + periodMs) return { code: e.next, left: Math.ceil((e.expiresAt + periodMs - now) / 1000) };
  return { code: null, left: 0 };
}

const accountCount = (n: number) => `${n} ${n === 1 ? "account" : "accounts"}`;

// useSearchParams needs a Suspense boundary, or `next build` fails to prerender the page.
export default function AuthenticatorRoute() {
  return (
    <Suspense fallback={null}>
      <AuthenticatorPage />
    </Suspense>
  );
}

function AuthenticatorPage() {
  const { user } = useAuth();
  const allowed = canAccessCredentials(user?.role);
  const isAdmin = useVault().status?.role === "admin";
  const router = useRouter();
  const sectionParam = useSearchParams().get("section");

  const [state, setState] = useState<Load>({ kind: "loading" });
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AuthenticatorEntry | null>(null);
  const [sectionForm, setSectionForm] = useState<null | { section: AuthenticatorSection | null }>(null);
  const [deleted, setDeleted] = useState<DeletedAuthenticator[] | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    window.clearTimeout(timer.current);
    try {
      const sentAt = Date.now();
      const res = await listAuthenticators();
      // Server time minus ours, measured at the middle of the round trip.
      const skew = res.now - Math.round((sentAt + Date.now()) / 2);
      setState({ kind: "ready", items: res.items, sections: res.sections, skew });
      setRefreshFailed(false);
      // Refetch a moment after the earliest `next` code has taken over, so a
      // fresh `next` is always on hand before it's needed.
      const soonest = Math.min(...res.items.map((i) => i.expiresAt ?? Infinity));
      if (Number.isFinite(soonest)) {
        const wait = soonest - res.now + 1000 + Math.random() * 2000;
        timer.current = window.setTimeout(() => {
          if (document.visibilityState === "visible") void load();
        }, Math.max(1000, wait));
      }
    } catch (e) {
      setState((s) =>
        s.kind === "ready"
          ? s
          : { kind: "error", status: apiErrorStatus(e), message: e instanceof Error ? e.message : "Request failed" },
      );
      setRefreshFailed(true);
      if (apiErrorStatus(e) !== 401 && apiErrorStatus(e) !== 403) {
        timer.current = window.setTimeout(() => {
          if (document.visibilityState === "visible") void load();
        }, RETRY_MS);
      }
    }
  }, []);

  const loadDeleted = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setDeleted(await listDeletedAuthenticators());
    } catch {
      setDeleted([]);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!allowed) return;
    void load();
    void loadDeleted();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
      else window.clearTimeout(timer.current);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(timer.current);
    };
  }, [allowed, load, loadDeleted]);

  // Countdown clock.
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, []);

  // A search belongs to one view; switching sections starts fresh.
  useEffect(() => setQuery(""), [sectionParam]);

  const ready = state.kind === "ready" ? state : null;
  const serverNow = now + (ready?.skew ?? 0);
  const sectionName = useMemo(() => new Map(ready?.sections.map((s) => [s.id, s.name]) ?? []), [ready]);

  // `undefined` = the cards view; null name = the section in the URL no longer exists.
  const open: Open | null | undefined = useMemo(() => {
    if (sectionParam === null) return undefined;
    if (sectionParam === NO_SECTION) return { id: null, name: "No section" };
    const id = Number(sectionParam);
    const name = sectionName.get(id);
    if (name === undefined) return ready ? null : undefined;
    return { id, name };
  }, [sectionParam, sectionName, ready]);

  const q = query.trim().toLowerCase();
  const matches = (i: AuthenticatorEntry) => `${i.name} ${i.account} ${i.issuer}`.toLowerCase().includes(q);
  const inOpen = ready && open ? ready.items.filter((i) => i.sectionId === open.id && (!q || matches(i))) : null;
  const searchHits = ready && open === undefined && q ? ready.items.filter(matches) : null;
  const counts = useMemo(() => {
    const m = new Map<number | null, number>();
    for (const i of ready?.items ?? []) m.set(i.sectionId, (m.get(i.sectionId) ?? 0) + 1);
    return m;
  }, [ready]);

  const openSection = (id: number | null) => router.push(`${PAGE_PATH}?section=${id === null ? NO_SECTION : id}`);
  const backToSections = () => router.push(PAGE_PATH);

  async function copyCode(entry: AuthenticatorEntry, code: string) {
    if (await copySecret(code)) {
      notify.success(`Copied ${entry.name} code`, { description: CLIPBOARD_CLEAR_LABEL });
      reportAuthenticatorCopy(entry.id);
    } else {
      notify.error("Couldn’t copy", { description: "Click inside the page, then try again." });
    }
  }

  function added({ added: n, failed, skipped }: AddResult) {
    notify.success(n === 1 ? "Account added" : `${n} accounts added`, {
      description: [...failed.map((f) => `Not added: ${f}`), ...skipped.map((s) => `Skipped: ${s}`)].join(" · ") || undefined,
    });
    void load();
  }

  async function saveEdit(patch: AuthenticatorPatch) {
    if (!editing) return;
    await updateAuthenticator(editing.id, patch);
    notify.success("Changes saved");
    setEditing(null);
    await load();
  }

  async function remove(entry: AuthenticatorEntry) {
    const ok = await confirm({
      title: `Delete ‘${entry.name}’?`,
      body:
        "Its codes disappear for everyone. Make sure the account still has another way to sign in. A Credentials admin can restore it from Recently deleted.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await deleteAuthenticator(entry.id);
      notify.success("Account deleted");
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t delete", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function restore(d: DeletedAuthenticator) {
    try {
      await restoreAuthenticator(d.id);
      notify.success(`Restored ‘${d.name}’`);
      await Promise.all([load(), loadDeleted()]);
    } catch (e) {
      notify.error("Couldn’t restore", { description: e instanceof Error ? e.message : undefined });
    }
  }

  async function saveSection(name: string) {
    if (!sectionForm) return;
    if (sectionForm.section) {
      await renameAuthenticatorSection(sectionForm.section.id, name);
      notify.success("Section renamed");
    } else {
      const created = await createAuthenticatorSection(name);
      notify.success(`Section ‘${created.name}’ added`);
    }
    setSectionForm(null);
    await load();
  }

  async function removeSection(section: AuthenticatorSection) {
    const n = counts.get(section.id) ?? 0;
    if (n > 0) {
      notify.error(`‘${section.name}’ still has ${accountCount(n)}`, {
        description: "Move them to another section (Edit) or delete them first.",
      });
      return;
    }
    const ok = await confirm({ title: `Delete section ‘${section.name}’?`, body: "It has no accounts.", confirmLabel: "Delete" });
    if (!ok) return;
    try {
      await deleteAuthenticatorSection(section.id);
      notify.success("Section deleted");
      await load();
    } catch (e) {
      notify.error("Couldn’t delete the section", {
        description:
          apiErrorCode(e) === "section_not_empty"
            ? "Someone just added an account to it."
            : e instanceof Error
              ? e.message
              : undefined,
      });
      await load();
    }
  }

  if (!allowed || (state.kind === "error" && state.status === 403)) {
    return (
      <Page>
        <Panel
          icon={<KeyRound size={22} />}
          title="No access"
          body="Your role can't view the authenticator. Ask an admin if you need access."
        />
      </Page>
    );
  }

  const searchBox = (placeholder: string) => (
    <div className="relative mb-4 max-w-sm">
      <Search size={16} aria-hidden className="absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary pointer-events-none" />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className={clsx(textInput, "pl-9")}
      />
    </div>
  );

  const codeList = (items: AuthenticatorEntry[], withSection: boolean) => (
    <ul className="space-y-3">
      {items.map((entry) => (
        <CodeRow
          key={entry.id}
          entry={entry}
          section={withSection ? (entry.sectionId === null ? "No section" : sectionName.get(entry.sectionId) ?? null) : null}
          view={shown(entry, serverNow)}
          onCopy={(code) => void copyCode(entry, code)}
          onEdit={() => setEditing(entry)}
          onDelete={() => void remove(entry)}
        />
      ))}
    </ul>
  );

  const refreshNote = refreshFailed && (
    <p className="mb-3 text-[13px] text-status-offline">Couldn’t refresh the codes. Retrying…</p>
  );

  let body: React.ReactNode;
  if (state.kind === "error") {
    body = (
      <Panel
        icon={<RefreshCw size={22} />}
        title="Couldn’t load the codes"
        body={state.message}
        action={
          <button type="button" onClick={() => void load()} className={secondaryButton}>
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        }
      />
    );
  } else if (!ready) {
    body = (
      <ul className={open === undefined ? "grid gap-4 sm:grid-cols-2 lg:grid-cols-3" : "space-y-3"} aria-label="Loading">
        {Array.from({ length: 3 }, (_, i) => (
          <li key={i} className="h-[92px] rounded-xl border border-border-subtle bg-bg-surface animate-pulse" />
        ))}
      </ul>
    );
  } else if (open === null) {
    body = (
      <Panel
        icon={<KeyRound size={22} />}
        title="Section not found"
        body="It may have been renamed or deleted."
        action={
          <button type="button" onClick={backToSections} className={secondaryButton}>
            All sections
          </button>
        }
      />
    );
  } else if (open) {
    const total = counts.get(open.id) ?? 0;
    body =
      total === 0 ? (
        <Panel
          icon={<KeyRound size={22} />}
          title={`No accounts in ${open.name} yet`}
          body="Add an account to start generating 2FA codes."
          action={
            <button type="button" onClick={() => setAdding(true)} className={primaryButton}>
              <Plus size={15} aria-hidden /> Add account
            </button>
          }
        />
      ) : (
        <>
          {total > 4 && searchBox(`Search ${open.name}`)}
          {refreshNote}
          {inOpen && inOpen.length > 0 ? (
            codeList(inOpen, false)
          ) : (
            <p className="text-sm text-text-tertiary">No accounts match “{query.trim()}”.</p>
          )}
        </>
      );
  } else {
    const noSectionCount = counts.get(null) ?? 0;
    const empty = ready.sections.length === 0 && noSectionCount === 0;
    body = empty ? (
      <Panel
        icon={<FolderPlus size={22} />}
        title="No sections yet"
        body="Create a section for each platform (TFB, Centroid, Internal…), then add its 2FA accounts inside."
        action={
          <button type="button" onClick={() => setSectionForm({ section: null })} className={primaryButton}>
            <FolderPlus size={15} aria-hidden /> New section
          </button>
        }
      />
    ) : (
      <>
        {ready.items.length > 0 && searchBox("Search all accounts")}
        {refreshNote}
        {searchHits ? (
          searchHits.length > 0 ? (
            codeList(searchHits, true)
          ) : (
            <p className="text-sm text-text-tertiary">No accounts match “{query.trim()}”.</p>
          )
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {ready.sections.map((s) => (
              <SectionCard
                key={s.id}
                name={s.name}
                count={counts.get(s.id) ?? 0}
                onOpen={() => openSection(s.id)}
                onRename={() => setSectionForm({ section: s })}
                onDelete={() => void removeSection(s)}
              />
            ))}
            {noSectionCount > 0 && (
              <SectionCard name="No section" muted count={noSectionCount} onOpen={() => openSection(null)} />
            )}
          </ul>
        )}
      </>
    );
  }

  const header =
    open === undefined ? (
      <PageHeader
        eyebrow="Credentials"
        title="Authenticator"
        subtitle="Two-factor codes for shared accounts, by platform. Open a section to see its codes."
        actions={
          <button type="button" onClick={() => setSectionForm({ section: null })} disabled={!ready} className={primaryButton}>
            <FolderPlus size={15} aria-hidden /> New section
          </button>
        }
      />
    ) : (
      <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <button
            type="button"
            onClick={backToSections}
            aria-label="Back to sections"
            className="mt-1 shrink-0 p-1.5 rounded-md text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          >
            <ArrowLeft size={20} />
          </button>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-text-accent">Authenticator</p>
            {open ? (
              <h1 className="mt-1 text-3xl md:text-[2.25rem] font-semibold leading-[1.1] tracking-[-0.02em] text-text-primary break-words">
                {open.name}
              </h1>
            ) : (
              <div className="mt-2 h-9 w-48 rounded bg-bg-elevated animate-pulse" aria-hidden />
            )}
            {open && (
              <p className="mt-1 text-[15px] text-text-tertiary">
                {accountCount(counts.get(open.id) ?? 0)} · tap a code to copy it
              </p>
            )}
          </div>
        </div>
        {open && (
          <button type="button" onClick={() => setAdding(true)} className={primaryButton}>
            <Plus size={15} aria-hidden /> Add account
          </button>
        )}
      </header>
    );

  return (
    <Page>
      {header}
      {body}

      {open === undefined && isAdmin && deleted && deleted.length > 0 && (
        <section className="mt-8">
          <button
            type="button"
            onClick={() => setShowDeleted((s) => !s)}
            aria-expanded={showDeleted}
            className="flex items-center gap-2 text-sm font-medium text-text-secondary hover:text-text-primary"
          >
            <ChevronRight size={15} aria-hidden className={clsx("transition-transform", showDeleted && "rotate-90")} />
            Recently deleted <span className="text-text-tertiary">({deleted.length})</span>
          </button>
          {showDeleted && (
            <ul className="mt-3 space-y-2">
              {deleted.map((d) => (
                <li
                  key={d.id}
                  className="flex items-center gap-3 rounded-xl border border-border-subtle bg-bg-surface px-4 py-3 opacity-70"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-text-primary truncate">{d.name}</p>
                    <p className="text-[12px] text-text-tertiary">
                      {d.account ? `${d.account} · ` : ""}
                      {d.sectionId !== null && sectionName.has(d.sectionId) ? `${sectionName.get(d.sectionId)} · ` : ""}
                      deleted {new Date(d.deletedAt).toLocaleString()}
                      {d.deletedBy ? ` by ${d.deletedBy}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void restore(d)}
                    aria-label={`Restore ${d.name}`}
                    className={secondaryButton}
                  >
                    <RotateCcw size={14} aria-hidden /> Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <AuthenticatorAddModal
        open={adding}
        sectionId={open?.id ?? null}
        onClose={() => setAdding(false)}
        onAdded={added}
      />
      <AuthenticatorEditModal
        entry={editing}
        sections={ready?.sections ?? []}
        onClose={() => setEditing(null)}
        onSave={saveEdit}
      />
      <SectionFormModal
        open={!!sectionForm}
        section={sectionForm?.section ?? null}
        onClose={() => setSectionForm(null)}
        onSave={saveSection}
      />
      {confirmDialog}
    </Page>
  );
}

function SectionCard({
  name,
  count,
  muted = false,
  onOpen,
  onRename,
  onDelete,
}: {
  name: string;
  count: number;
  muted?: boolean;
  onOpen: () => void;
  onRename?: () => void;
  onDelete?: () => void;
}) {
  return (
    <li
      className={clsx(
        "group relative flex items-start gap-3 rounded-xl border border-border-subtle border-l-[3px] bg-bg-surface p-5 transition-colors hover:bg-bg-elevated",
        muted ? "border-l-[var(--border-subtle)]" : "border-l-[var(--text-accent)]",
      )}
    >
      <span
        aria-hidden
        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-bg-elevated text-text-secondary group-hover:bg-bg-base"
      >
        <KeyRound size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="text-lg font-semibold tracking-tight text-text-primary break-words">
          <button
            type="button"
            onClick={onOpen}
            className="text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:shadow-[var(--focus-ring)]"
          >
            {name}
          </button>
        </h3>
        <p className="mt-0.5 text-[13px] text-text-tertiary">{accountCount(count)}</p>
      </div>
      {onRename && onDelete && (
        <div className="relative z-10 -mr-2 -mt-1">
          <RowMenu name={name} editLabel="Rename" onEdit={onRename} onDelete={onDelete} />
        </div>
      )}
    </li>
  );
}

function SectionFormModal({
  open,
  section,
  onClose,
  onSave,
}: {
  open: boolean;
  section: AuthenticatorSection | null;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Reset while rendering the newly opened dialog (not in an effect), so it
  // never shows the last dialog's text for a frame.
  const openKey = open ? `section:${section?.id ?? "new"}` : null;
  const [shownKey, setShownKey] = useState<string | null>(null);
  if (openKey !== shownKey) {
    setShownKey(openKey);
    if (openKey) {
      setName(section?.name ?? "");
      setError(null);
      setSaving(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (!name.trim()) {
      setError("Enter a name, e.g. TFB.");
      return;
    }
    setSaving(true);
    try {
      await onSave(name.trim());
    } catch (err) {
      setError(
        apiErrorCode(err) === "section_exists"
          ? "A section with that name already exists."
          : err instanceof Error
            ? err.message
            : "Save failed",
      );
      setSaving(false);
    }
  }

  const formId = "authenticator-section";
  return (
    <Modal
      open={open}
      title={section ? "Rename section" : "New section"}
      onClose={() => !saving && onClose()}
      footer={
        <>
          <button type="button" onClick={onClose} className={ghostButton} disabled={saving}>
            Cancel
          </button>
          <button type="submit" form={formId} className={primaryButton} disabled={saving}>
            {saving && <Loader2 size={15} className="animate-spin" aria-hidden />}
            {section ? "Save" : "Create"}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-2">
        <label htmlFor="otp-section-name" className="block text-sm font-medium text-text-primary mb-1.5">
          Name
        </label>
        <input
          id="otp-section-name"
          autoFocus
          value={name}
          maxLength={AUTHENTICATOR_LIMITS.sectionName}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g., TFB, Centroid, Internal"
          className={textInput}
        />
        {error && <p className="text-[13px] text-status-offline">{error}</p>}
      </form>
    </Modal>
  );
}

function CodeRow({
  entry,
  section,
  view,
  onCopy,
  onEdit,
  onDelete,
}: {
  entry: AuthenticatorEntry;
  /** Shown as a chip in search results across sections. */
  section: string | null;
  view: { code: string | null; left: number };
  onCopy: (code: string) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const warn = view.code !== null && view.left <= WARN_SECONDS;
  const broken = entry.code === null;
  return (
    <li className="flex items-center gap-3 sm:gap-4 rounded-2xl border border-border-subtle bg-bg-surface pl-3 pr-1.5 sm:pl-4 sm:pr-2 py-3">
      <span
        aria-hidden
        className="hidden min-[400px]:inline-flex h-11 w-11 sm:h-12 sm:w-12 shrink-0 items-center justify-center rounded-xl bg-bg-elevated text-text-secondary"
      >
        <KeyRound size={20} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] sm:text-[17px] font-semibold text-text-primary truncate" title={entry.name}>
          {entry.name}
        </p>
        <p className="text-[13px] sm:text-sm text-text-tertiary truncate" title={entry.account || undefined}>
          {section && (
            <span className="mr-1.5 rounded border border-border-subtle px-1.5 py-px text-[11px] font-medium text-text-secondary">
              {section}
            </span>
          )}
          {entry.account || entry.issuer || "\u00a0"}
        </p>
      </div>
      {broken ? (
        <span className="text-[13px] text-status-offline shrink-0">Key unreadable</span>
      ) : view.code === null ? (
        <span className="text-2xl sm:text-3xl tabular-nums text-text-disabled shrink-0" aria-label="Refreshing code">
          {"–".repeat(3)} {"–".repeat(3)}
        </span>
      ) : (
        <button
          type="button"
          onClick={() => onCopy(view.code!)}
          title="Copy code"
          aria-label={`Copy ${entry.name} code, ${view.left} seconds left`}
          className={clsx(
            "shrink-0 rounded-lg px-1.5 py-0.5 text-2xl sm:text-[2rem] leading-none font-medium tabular-nums tracking-wide transition-colors hover:bg-bg-elevated",
            warn ? "text-status-offline" : "text-text-primary",
          )}
        >
          {groupOtp(view.code)}
        </button>
      )}
      {!broken && <Countdown left={view.code === null ? 0 : view.left} period={entry.period} warn={warn} />}
      <RowMenu name={entry.name} onEdit={onEdit} onDelete={onDelete} />
    </li>
  );
}

function Countdown({ left, period, warn }: { left: number; period: number; warn: boolean }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, left / period));
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      aria-hidden
      className={clsx("shrink-0 -rotate-90", warn ? "text-status-offline" : "text-text-accent")}
    >
      <circle cx="12" cy="12" r={r} fill="none" strokeWidth="3" className="stroke-current opacity-20" />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        className="stroke-current transition-[stroke-dashoffset] duration-500 ease-linear"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - frac)}
      />
    </svg>
  );
}

function RowMenu({
  name,
  editLabel = "Edit",
  onEdit,
  onDelete,
}: {
  name: string;
  editLabel?: string;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const item =
    "flex w-full items-center gap-2 px-3 py-2 text-sm text-text-secondary hover:bg-bg-elevated hover:text-text-primary";
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={`More for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
      >
        <MoreVertical size={18} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-20 mt-1 w-36 overflow-hidden rounded-lg border border-border-subtle bg-bg-surface py-1 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              setOpen(false);
              onEdit();
            }}
          >
            <Pencil size={14} aria-hidden /> {editLabel}
          </button>
          <button
            type="button"
            role="menuitem"
            className={clsx(item, "hover:text-status-offline")}
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            <Trash2 size={14} aria-hidden /> Delete
          </button>
        </div>
      )}
    </div>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return <div className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-10">{children}</div>;
}
