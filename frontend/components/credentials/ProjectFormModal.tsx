"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Loader2, Plus, X } from "lucide-react";
import { CREDENTIAL_LIMITS, type ProjectInput, type ProjectStatus } from "@/lib/credentials";
import { Modal, ghostButton, primaryButton, textInput } from "./Modal";

const EMPTY: ProjectInput = { name: "", status: "active", tags: [] };

const label = "block text-sm font-medium text-text-primary mb-1.5";

/** Create a project (anyone in the vault) or edit its details (Credentials admins). */
export function ProjectFormModal({
  open,
  initial,
  suggestions = [],
  onClose,
  onSubmit,
}: {
  open: boolean;
  // null = create.
  initial: ProjectInput | null;
  // Tags used on other projects, offered as one-click picks.
  suggestions?: string[];
  onClose: () => void;
  onSubmit: (value: ProjectInput) => Promise<void>;
}) {
  const [value, setValue] = useState<ProjectInput>(EMPTY);
  const [tagDraft, setTagDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    // Copy only the editable fields: callers may pass a whole project row.
    setValue(
      initial
        ? {
            name: initial.name,
            status: initial.status,
            tags: [...initial.tags],
          }
        : EMPTY,
    );
    setTagDraft("");
    setError(null);
    setSubmitting(false);
  }, [open, initial]);

  const set = (patch: Partial<ProjectInput>) => setValue((v) => ({ ...v, ...patch }));

  function addTag(raw: string) {
    const tag = raw.trim().slice(0, CREDENTIAL_LIMITS.tag);
    setTagDraft("");
    if (!tag || value.tags.length >= CREDENTIAL_LIMITS.tags) return;
    if (value.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return;
    set({ tags: [...value.tags, tag] });
  }

  const draftLc = tagDraft.trim().toLowerCase();
  const picks = suggestions
    .filter((s) => !value.tags.some((t) => t.toLowerCase() === s.toLowerCase()))
    .filter((s) => !draftLc || s.toLowerCase().includes(draftLc))
    .slice(0, 8);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const name = value.name.trim();
    if (!name) {
      setError("Project name is required");
      return;
    }
    // A tag still in the box counts: users rarely press Enter on the last one.
    const pending = tagDraft.trim();
    const tags =
      pending && !value.tags.some((t) => t.toLowerCase() === pending.toLowerCase())
        ? [...value.tags, pending.slice(0, CREDENTIAL_LIMITS.tag)].slice(0, CREDENTIAL_LIMITS.tags)
        : value.tags;
    setSubmitting(true);
    try {
      await onSubmit({ ...value, name, tags });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setSubmitting(false);
    }
  }

  const close = () => {
    if (!submitting) onClose();
  };

  return (
    <Modal
      open={open}
      title={initial ? "Edit Project" : "New Project"}
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={ghostButton} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" form="project-form" className={primaryButton} disabled={submitting}>
            {submitting && <Loader2 size={15} className="animate-spin" aria-hidden />}
            {initial ? "Save Changes" : "Create Project"}
          </button>
        </>
      }
    >
      <form id="project-form" onSubmit={submit} noValidate className="space-y-5">
        <div>
          <label htmlFor="project-name" className={label}>
            Project name <span className="text-text-accent">*</span>
          </label>
          <input
            id="project-name"
            autoFocus
            value={value.name}
            maxLength={CREDENTIAL_LIMITS.projectName}
            onChange={(e) => set({ name: e.target.value })}
            placeholder="e.g., CentFX"
            aria-invalid={!!error && !value.name.trim()}
            className={clsx(textInput, error && !value.name.trim() && "border-status-offline")}
          />
        </div>

        <div>
          <label htmlFor="project-tag" className={label}>
            Modules
          </label>
          <div
            className={clsx(
              textInput,
              "flex flex-wrap items-center gap-1.5 min-h-10 cursor-text focus-within:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]",
            )}
            onClick={() => document.getElementById("project-tag")?.focus()}
          >
            {value.tags.map((t) => (
              <span key={t} className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] font-medium bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)] text-text-accent">
                {t}
                <button
                  type="button"
                  onClick={() => set({ tags: value.tags.filter((x) => x !== t) })}
                  aria-label={`Remove ${t}`}
                  className="rounded hover:text-text-primary"
                >
                  <X size={12} />
                </button>
              </span>
            ))}
            <input
              id="project-tag"
              value={tagDraft}
              maxLength={CREDENTIAL_LIMITS.tag}
              disabled={value.tags.length >= CREDENTIAL_LIMITS.tags}
              onChange={(e) => {
                const v = e.target.value;
                if (v.endsWith(",")) addTag(v.slice(0, -1));
                else setTagDraft(v);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag(tagDraft);
                } else if (e.key === "Backspace" && !tagDraft && value.tags.length) {
                  set({ tags: value.tags.slice(0, -1) });
                }
              }}
              placeholder={value.tags.length ? "" : "e.g., Meta Management"}
              className="flex-1 min-w-[8rem] bg-transparent outline-none focus-visible:shadow-none text-sm text-text-primary placeholder:text-text-disabled"
            />
          </div>
          {picks.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Suggested modules">
              {picks.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => addTag(s)}
                  className="inline-flex items-center gap-1 rounded-md border border-border-subtle px-2 py-0.5 text-[12px] text-text-secondary hover:text-text-primary hover:bg-bg-elevated"
                >
                  <Plus size={11} aria-hidden /> {s}
                </button>
              ))}
            </div>
          )}
          <p className="mt-1.5 text-[12px] text-text-tertiary">Press Enter or comma to add. Up to {CREDENTIAL_LIMITS.tags}.</p>
        </div>

        <fieldset>
          <legend className={label}>Status</legend>
          <div className="flex gap-4">
            {(["active", "inactive"] as const satisfies readonly ProjectStatus[]).map((s) => (
              <label key={s} className="inline-flex items-center gap-2 text-sm text-text-secondary cursor-pointer">
                <input
                  type="radio"
                  name="project-status"
                  value={s}
                  checked={value.status === s}
                  onChange={() => set({ status: s })}
                  className="accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
                />
                {s === "active" ? "Active" : "Inactive"}
              </label>
            ))}
          </div>
        </fieldset>

        {error && (
          <p role="alert" className="text-sm text-status-offline">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
