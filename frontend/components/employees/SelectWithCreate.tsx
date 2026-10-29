"use client";

import { useState } from "react";
import { Pencil, Plus } from "lucide-react";

import { apiFailure } from "@/lib/employees";

const NEW = "__new";

type Option = { id: number; name: string };

/**
 * A select over existing items (departments, roles) whose last option,
 * "+ New …", turns it into a name field that creates the item and selects it,
 * so an empty list is never a dead end. With `onRename`, a pencil next to the
 * select renames the selected item in place (e.g. to fix a typo). Uses the
 * page's `.input` style.
 */
export function SelectWithCreate({
  value,
  options,
  emptyLabel,
  newLabel,
  onChange,
  onCreate,
  onRename,
  invalid = false,
}: {
  value: number | null;
  options: Option[];
  /** Label of the "none" choice, e.g. "Unassigned". */
  emptyLabel: string;
  /** e.g. "role" → "+ New role…" */
  newLabel: string;
  onChange: (id: number | null) => void;
  /** Create on the server and return it; the caller adds it to `options`. */
  onCreate: (name: string) => Promise<Option>;
  /** Rename on the server and return it; the caller updates `options`. */
  onRename?: (id: number, name: string) => Promise<Option>;
  invalid?: boolean;
}) {
  // "create" = naming a new item; "rename" = renaming the selected one.
  const [mode, setMode] = useState<"select" | "create" | "rename">("select");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const selected = value == null ? null : options.find((o) => o.id === value) ?? null;

  function close() {
    setMode("select");
    setName("");
    setErr(null);
  }

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setErr(`Enter a ${newLabel} name.`);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (mode === "rename" && selected && onRename) {
        await onRename(selected.id, trimmed);
      } else {
        const created = await onCreate(trimmed);
        onChange(created.id);
      }
      close();
    } catch (e: unknown) {
      setErr(apiFailure(e, mode === "rename" ? `Couldn't rename the ${newLabel}.` : `Couldn't add the ${newLabel}.`).message);
    } finally {
      setBusy(false);
    }
  }

  if (mode !== "select") {
    const renaming = mode === "rename";
    return (
      <div>
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={name}
            onChange={(e) => {
              setName(e.target.value.slice(0, 80));
              setErr(null);
            }}
            onFocus={(e) => renaming && e.currentTarget.select()}
            onKeyDown={(e) => {
              // Enter saves; it must not submit the surrounding form.
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              }
            }}
            placeholder={renaming ? `${newLabel[0].toUpperCase()}${newLabel.slice(1)} name` : `New ${newLabel} name`}
            aria-label={renaming ? `Rename ${newLabel}` : `New ${newLabel} name`}
            aria-invalid={!!err}
            className="input min-w-0 flex-1"
          />
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            className="shrink-0 inline-flex items-center gap-1 px-3 py-2 rounded-md text-sm bg-text-accent hover:opacity-90 text-bg-base font-medium disabled:opacity-60"
          >
            {renaming ? (
              "Save"
            ) : (
              <>
                <Plus size={14} /> Add
              </>
            )}
          </button>
          <button
            type="button"
            onClick={close}
            className="shrink-0 px-3 py-2 rounded-md text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors"
          >
            Cancel
          </button>
        </div>
        {err && (
          <div role="alert" className="mt-1 text-xs text-status-offline">
            {err}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <select
        value={value == null ? "" : value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === NEW) {
            setName("");
            setMode("create");
            return;
          }
          onChange(v === "" ? null : Number(v));
        }}
        aria-invalid={invalid}
        className="input min-w-0 flex-1"
      >
        <option value="">{emptyLabel}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
        <option value={NEW}>+ New {newLabel}…</option>
      </select>
      {onRename && selected && (
        <button
          type="button"
          onClick={() => {
            setName(selected.name);
            setErr(null);
            setMode("rename");
          }}
          title={`Rename ${newLabel} "${selected.name}"`}
          aria-label={`Rename ${newLabel} ${selected.name}`}
          className="shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-md border border-border-subtle text-text-tertiary hover:bg-bg-elevated hover:text-text-accent transition-colors"
        >
          <Pencil size={14} />
        </button>
      )}
    </div>
  );
}
