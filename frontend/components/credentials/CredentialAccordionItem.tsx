"use client";
import { useId, useState } from "react";
import clsx from "clsx";
import { ChevronDown, Copy, KeyRound, Loader2, Pencil, Trash2 } from "lucide-react";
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
import { SecretValue } from "./SecretValue";

const iconButton =
  "inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition-colors duration-200 hover:bg-bg-elevated hover:text-text-primary disabled:opacity-50";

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
  onDelete: (item: CredentialSummary) => void;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [credential, setCredential] = useState<Credential | null>(null);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    <li
      className={clsx(
        "rounded-2xl border bg-bg-surface transition-colors duration-200",
        open
          ? "border-[color-mix(in_srgb,var(--text-accent)_45%,transparent)]"
          : "border-border-subtle hover:border-[color-mix(in_srgb,var(--text-primary)_18%,transparent)]",
      )}
    >
      <div className="flex items-center gap-1 pr-2 sm:pr-3">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={panelId}
          className="group flex min-w-0 flex-1 items-center gap-3 rounded-2xl py-3.5 pl-4 pr-1 text-left sm:gap-4 sm:pl-5 sm:pr-2"
        >
          <span
            aria-hidden
            className={clsx(
              "hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle transition-colors duration-200 sm:inline-flex",
              open ? "bg-bg-base text-text-accent" : "bg-bg-elevated text-text-secondary group-hover:text-text-primary",
            )}
          >
            <KeyRound size={17} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[17px] font-semibold tracking-tight text-text-primary">{item.summary}</span>
            <span className="mt-0.5 block text-[13px] text-text-tertiary">
              {item.fieldCount} {item.fieldCount === 1 ? "field" : "fields"}
            </span>
          </span>
          <ChevronDown
            size={18}
            aria-hidden
            className={clsx(
              "shrink-0 text-text-tertiary transition-transform duration-200 group-hover:text-text-primary",
              open && "rotate-180",
            )}
          />
        </button>
        <span aria-hidden className="mx-1 hidden h-6 w-px bg-[var(--border-subtle)] sm:block" />
        <button
          type="button"
          onClick={() => void copyAll()}
          disabled={copying}
          aria-label={`Copy all fields of ${item.summary}`}
          title="Copy all"
          className={iconButton}
        >
          {copying ? <Loader2 size={17} className="animate-spin" /> : <Copy size={17} />}
        </button>
        <button
          type="button"
          onClick={() => onEdit(item)}
          aria-label={`Edit ${item.summary}`}
          title="Edit"
          className={iconButton}
        >
          <Pencil size={17} />
        </button>
        <button
          type="button"
          onClick={() => onDelete(item)}
          aria-label={`Delete ${item.summary}`}
          title="Delete"
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition-colors duration-200 hover:bg-[color-mix(in_srgb,var(--status-offline)_12%,transparent)] hover:text-status-offline"
        >
          <Trash2 size={17} />
        </button>
      </div>
      {open && (
        <div id={panelId} className="border-t border-border-subtle px-4 pb-4 pt-3 sm:px-5">
          {loading ? (
            <div className="space-y-2 animate-pulse" aria-label="Loading fields">
              {Array.from({ length: Math.min(item.fieldCount || 1, 4) }, (_, i) => (
                <div key={i} className="h-11 rounded-lg bg-bg-elevated" />
              ))}
            </div>
          ) : error ? (
            <p className="text-sm text-text-tertiary">
              {error}{" "}
              <button type="button" onClick={() => void fetchValues()} className="font-semibold text-text-accent underline">
                Retry
              </button>
            </p>
          ) : credential ? (
            <dl className="space-y-2">
              {credential.fields.map((f) => (
                <div
                  key={f.id}
                  className="grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-[minmax(140px,200px)_1fr] sm:items-center"
                >
                  <dt className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-tertiary break-words">
                    {f.name}
                  </dt>
                  <dd className="min-w-0 rounded-lg border border-border-subtle bg-bg-base py-1 pl-3 pr-1">
                    <SecretValue
                      label={f.name}
                      value={f.value}
                      secret={f.isSecret}
                      onReveal={() => reportCredentialEvent(credential.id, "reveal", f.name)}
                      onCopy={() => void copyField(f.name, f.value)}
                    />
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      )}
    </li>
  );
}
