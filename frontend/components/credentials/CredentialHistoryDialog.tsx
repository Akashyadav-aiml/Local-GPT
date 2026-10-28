"use client";

/**
 * Previous versions of one credential, newest first. The list carries no
 * values; "Show values" fetches one version (the server records a
 * `view_version`), and closing the dialog drops them from memory.
 */

import { useEffect, useState } from "react";
import { ChevronDown, History, Loader2 } from "lucide-react";
import clsx from "clsx";

import { notify } from "@/lib/notify";
import {
  CLIPBOARD_CLEAR_LABEL,
  copySecret,
  getCredentialVersion,
  listCredentialVersions,
  reportCredentialEvent,
  type CredentialSummary,
  type CredentialVersion,
  type CredentialVersionSummary,
} from "@/lib/credentials";
import { Modal, secondaryButton } from "./Modal";
import { SecretValue } from "./SecretValue";

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

export function CredentialHistoryDialog({
  item,
  onClose,
}: {
  /** The credential whose history is open; null = closed. */
  item: CredentialSummary | null;
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<CredentialVersionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [values, setValues] = useState<CredentialVersion | null>(null);
  const [loadingId, setLoadingId] = useState<number | null>(null);

  useEffect(() => {
    setVersions(null);
    setError(null);
    setOpenId(null);
    setValues(null);
    if (!item) return;
    let alive = true;
    listCredentialVersions(item.id)
      .then((v) => alive && setVersions(v))
      .catch((e) => alive && setError(e instanceof Error ? e.message : "Couldn't load the history."));
    return () => {
      alive = false;
    };
  }, [item]);

  async function toggle(v: CredentialVersionSummary) {
    if (!item) return;
    if (openId === v.id) {
      setOpenId(null);
      setValues(null);
      return;
    }
    setOpenId(v.id);
    setValues(null);
    setLoadingId(v.id);
    try {
      setValues(await getCredentialVersion(item.id, v.id));
    } catch (e) {
      notify.error("Couldn't load that version", { description: e instanceof Error ? e.message : undefined });
      setOpenId(null);
    } finally {
      setLoadingId(null);
    }
  }

  async function copyField(name: string, value: string, versionId: number) {
    if (!item) return;
    if (await copySecret(value)) {
      notify.success("Copied to clipboard", { description: CLIPBOARD_CLEAR_LABEL });
      reportCredentialEvent(item.id, "copy", name, versionId);
    } else {
      notify.error("Couldn't copy to clipboard");
    }
  }

  return (
    <Modal
      open={item !== null}
      wide
      title={item ? `History · ${item.summary}` : "History"}
      onClose={onClose}
      footer={
        <button type="button" onClick={onClose} className={secondaryButton}>
          Close
        </button>
      }
    >
      {error ? (
        <p role="alert" className="py-6 text-center text-sm text-status-offline">
          {error}
        </p>
      ) : !versions ? (
        <div className="flex justify-center py-8" aria-label="Loading history">
          <Loader2 size={20} className="animate-spin text-text-tertiary" />
        </div>
      ) : versions.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <History size={22} className="text-text-tertiary" aria-hidden />
          <p className="text-sm text-text-tertiary">No earlier versions. This credential hasn&apos;t been changed yet.</p>
        </div>
      ) : (
        <ol className="space-y-2">
          {versions.map((v, i) => {
            const open = openId === v.id;
            return (
              <li key={v.id} className="rounded-xl border border-border-subtle bg-bg-base">
                <button
                  type="button"
                  onClick={() => void toggle(v)}
                  aria-expanded={open}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-text-primary">
                      {v.summary}
                      {i === 0 && <span className="ml-2 text-xs font-medium text-text-tertiary">just before the current one</span>}
                    </p>
                    <p className="mt-0.5 text-xs text-text-tertiary">
                      Replaced {when(v.replacedAt)}
                      {v.replacedBy ? ` by ${v.replacedBy}` : ""} · saved {when(v.savedAt)}
                      {v.savedBy ? ` by ${v.savedBy}` : ""} · {v.fieldCount} {v.fieldCount === 1 ? "field" : "fields"}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs font-semibold text-text-secondary">
                    {loadingId === v.id ? <Loader2 size={14} className="animate-spin" /> : open ? "Hide" : "Show values"}
                  </span>
                  <ChevronDown
                    size={16}
                    aria-hidden
                    className={clsx("shrink-0 text-text-tertiary transition-transform", open && "rotate-180")}
                  />
                </button>
                {open && values && values.id === v.id && (
                  <dl className="space-y-2.5 px-4 pb-4">
                    {values.fields.map((f) => (
                      <SecretValue
                        key={f.id}
                        label={f.name}
                        value={f.value}
                        secret={f.isSecret}
                        onReveal={() => reportCredentialEvent(values.credentialId, "reveal", f.name, values.id)}
                        onCopy={() => void copyField(f.name, f.value, values.id)}
                      />
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Modal>
  );
}
