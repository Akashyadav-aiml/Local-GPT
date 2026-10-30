"use client";
import { useId, useState } from "react";
import clsx from "clsx";
import { ChevronRight, Copy, History, Loader2, Pencil, Trash2 } from "lucide-react";
import { notify } from "@/lib/notify";
import {
  CLIPBOARD_CLEAR_LABEL,
  copySecret,
  formatCredentialForCopy,
  getCredential,
  reportCredentialEvent,
  type Credential,
  type CredentialSummary,
} from "@/lib/credentials";
import { CredentialHistoryDialog } from "./CredentialHistoryDialog";
import { SecretValue } from "./SecretValue";

const iconButton =
  "p-1.5 sm:p-2 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-50";

/**
 * Collapsed: summary + field count + actions. Expanding fetches the values
 * (the server audits that as a view); collapsing drops them from memory.
 */
export function CredentialAccordionItem({
  item,
  onEdit,
  onDelete,
}: {
  item: CredentialSummary;
  onEdit: (item: CredentialSummary) => void;
  /** Credentials admins only (the server refuses others); leave unset to hide Delete. */
  onDelete?: (item: CredentialSummary) => void;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [credential, setCredential] = useState<Credential | null>(null);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  async function load(): Promise<Credential | null> {
    setError(null);
    try {
      return await getCredential(item.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn’t load credential";
      setError(msg);
      notify.error("Couldn’t load credential", { description: msg });
      return null;
    }
  }

  async function fetchValues() {
    setLoading(true);
    setCredential(await load());
    setLoading(false);
  }

  function toggle() {
    if (open) {
      setOpen(false);
      setCredential(null);
      return;
    }
    setOpen(true);
    void fetchValues();
  }

  async function copyAll() {
    setCopying(true);
    const c = credential ?? (await load());
    setCopying(false);
    if (!c) return;
    if (await copySecret(formatCredentialForCopy(c))) {
      notify.success("Copied to clipboard", { description: CLIPBOARD_CLEAR_LABEL });
      reportCredentialEvent(c.id, "copy");
    } else {
      notify.error("Couldn’t copy to clipboard");
    }
  }

  async function copyField(name: string, value: string) {
    if (await copySecret(value)) {
      notify.success("Copied to clipboard", { description: CLIPBOARD_CLEAR_LABEL });
      reportCredentialEvent(item.id, "copy", name);
    } else {
      notify.error("Couldn’t copy to clipboard");
    }
  }

  return (
    <li className="rounded-xl border border-border-subtle bg-bg-surface">
      <div className="flex items-center gap-0.5 sm:gap-1 pr-1.5 sm:pr-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={panelId}
          className="flex-1 min-w-0 flex items-center gap-2 sm:gap-3 pl-3 pr-1 sm:px-5 py-3.5 sm:py-4 text-left rounded-xl"
        >
          <ChevronRight
            size={18}
            aria-hidden
            className={clsx("shrink-0 text-text-tertiary transition-transform", open && "rotate-90")}
          />
          {/* Phones: the name gets two lines and the count moves under it, so
              the four action buttons don't squeeze it to a few letters. */}
          <span className="min-w-0 flex flex-col sm:flex-row sm:items-center sm:gap-3">
            <span className="min-w-0 line-clamp-2 sm:line-clamp-none sm:truncate text-[15px] sm:text-base font-semibold leading-snug text-text-primary tracking-tight">
              {item.summary}
            </span>
            <span className="shrink-0 text-xs sm:text-sm text-text-tertiary">
              {item.fieldCount} {item.fieldCount === 1 ? "field" : "fields"}
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => void copyAll()}
          disabled={copying}
          aria-label={`Copy all fields of ${item.summary}`}
          title="Copy all"
          className={iconButton}
        >
          {copying ? <Loader2 size={18} className="animate-spin" /> : <Copy size={18} />}
        </button>
        {(item.versionCount ?? 0) > 0 && (
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            aria-label={`Previous versions of ${item.summary}`}
            title={`Previous versions (${item.versionCount})`}
            className={iconButton}
          >
            <History size={18} />
          </button>
        )}
        <button
          type="button"
          onClick={() => onEdit(item)}
          aria-label={`Edit ${item.summary}`}
          title="Edit"
          className={iconButton}
        >
          <Pencil size={18} />
        </button>
        {onDelete && (
          <button
            type="button"
            onClick={() => onDelete(item)}
            aria-label={`Delete ${item.summary}`}
            title="Delete"
            className="p-1.5 sm:p-2 rounded-md text-status-offline hover:bg-bg-elevated transition-colors"
          >
            <Trash2 size={18} />
          </button>
        )}
      </div>
      {open && (
        <div id={panelId} className="px-4 pb-4 sm:px-6 sm:pb-5">
          {loading ? (
            <div className="space-y-2.5 animate-pulse" aria-label="Loading fields">
              {Array.from({ length: Math.min(item.fieldCount || 1, 4) }, (_, i) => (
                <div key={i} className="h-[72px] rounded-lg bg-bg-elevated" />
              ))}
            </div>
          ) : error ? (
            <p className="text-sm text-text-tertiary">
              {error}{" "}
              <button type="button" onClick={() => void fetchValues()} className="text-text-accent underline">
                Retry
              </button>
            </p>
          ) : credential ? (
            <dl className="space-y-2.5">
              {credential.fields.map((f) => (
                <SecretValue
                  key={f.id}
                  label={f.name}
                  value={f.value}
                  secret={f.isSecret}
                  onReveal={() => reportCredentialEvent(credential.id, "reveal", f.name)}
                  onCopy={() => void copyField(f.name, f.value)}
                />
              ))}
            </dl>
          ) : null}
        </div>
      )}
      <CredentialHistoryDialog item={historyOpen ? item : null} onClose={() => setHistoryOpen(false)} />
    </li>
  );
}
