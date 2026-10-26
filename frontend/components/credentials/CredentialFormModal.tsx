"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Eye, EyeOff, Loader2, Plus, X } from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import { CREDENTIAL_LIMITS, SECRET_NAME_RE, type CredentialInput } from "@/lib/credentials";
import { Modal, ghostButton, primaryButton, secondaryButton, textInput } from "./Modal";

type Row = {
  key: number;
  name: string;
  value: string;
  isSecret: boolean;
  // Once the user flips the toggle, the name no longer drives it.
  secretTouched: boolean;
  show: boolean;
};

type Errors = { summary?: string; form?: string; rows: Record<number, { name?: string; value?: string }> };

let nextKey = 1;
const blankRow = (): Row => ({ key: nextKey++, name: "", value: "", isSecret: false, secretTouched: false, show: false });

function rowsFrom(initial: CredentialInput | null): Row[] {
  if (!initial || initial.fields.length === 0) return [blankRow(), blankRow()];
  return initial.fields.map((f) => ({ ...blankRow(), ...f, secretTouched: true }));
}

const snapshot = (summary: string, rows: Row[]) =>
  JSON.stringify([summary.trim(), rows.filter((r) => r.name.trim() || r.value.trim()).map((r) => [r.name.trim(), r.value.trim(), r.isSecret])]);

/** Same checks as the server (backend/src/credentials/validate.js). */
function validate(summaryRaw: string, rows: Row[]): { input: CredentialInput | null; errors: Errors } {
  const errors: Errors = { rows: {} };
  const summary = summaryRaw.trim();
  if (!summary) errors.summary = "Summary is required";
  const fields: CredentialInput["fields"] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const name = r.name.trim();
    const value = r.value.trim();
    if (!name && !value) continue;
    const e: { name?: string; value?: string } = {};
    if (!name) e.name = "Name required";
    else if (seen.has(name.toLowerCase())) e.name = "Duplicate name";
    if (!value) e.value = "Value required";
    if (e.name || e.value) errors.rows[r.key] = e;
    seen.add(name.toLowerCase());
    fields.push({ name, value, isSecret: r.isSecret });
  }
  if (fields.length === 0) errors.form = "Add at least one field with a name and a value";
  const ok = !errors.summary && !errors.form && Object.keys(errors.rows).length === 0;
  return { input: ok ? { summary, fields } : null, errors };
}

export function CredentialFormModal({
  open,
  mode,
  initial,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "add" | "edit";
  initial: CredentialInput | null;
  onClose: () => void;
  onSubmit: (input: CredentialInput) => Promise<void>;
}) {
  const [summary, setSummary] = useState("");
  const [rows, setRows] = useState<Row[]>(() => rowsFrom(null));
  const [errors, setErrors] = useState<Errors>({ rows: {} });
  const [submitting, setSubmitting] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const baseline = useRef("");
  const asking = useRef(false);

  useEffect(() => {
    if (!open) return;
    const s = initial?.summary ?? "";
    const r = rowsFrom(initial);
    setSummary(s);
    setRows(r);
    setErrors({ rows: {} });
    setSubmitting(false);
    baseline.current = snapshot(s, r);
  }, [open, initial]);

  const requestClose = useCallback(async () => {
    if (submitting || asking.current) return;
    if (snapshot(summary, rows) !== baseline.current) {
      asking.current = true;
      const discard = await confirm({
        title: "Discard changes?",
        body: "Your edits to this credential will be lost.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
      });
      asking.current = false;
      if (!discard) return;
    }
    onClose();
  }, [submitting, summary, rows, confirm, onClose]);

  const closeHandler = useCallback(() => void requestClose(), [requestClose]);

  function patchRow(key: number, patch: Partial<Row>) {
    setRows((rs) =>
      rs.map((r) => {
        if (r.key !== key) return r;
        const next = { ...r, ...patch };
        if (patch.name !== undefined && !next.secretTouched) next.isSecret = SECRET_NAME_RE.test(patch.name);
        return next;
      }),
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const { input, errors: errs } = validate(summary, rows);
    setErrors(errs);
    if (!input) return;
    setSubmitting(true);
    try {
      await onSubmit(input);
    } catch (err) {
      setErrors({ rows: {}, form: err instanceof Error ? err.message : "Save failed" });
      setSubmitting(false);
    }
  }

  const formId = "credential-form";
  return (
    <>
      <Modal
        open={open}
        wide
        title={mode === "add" ? "Add New Credential" : "Edit Credential"}
        onClose={closeHandler}
        footer={
          <>
            <button type="button" onClick={closeHandler} className={ghostButton} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" form={formId} className={primaryButton} disabled={submitting}>
              {submitting && <Loader2 size={15} className="animate-spin" aria-hidden />}
              {mode === "add" ? "Add Credential" : "Save Changes"}
            </button>
          </>
        }
      >
        <form id={formId} onSubmit={submit} noValidate className="space-y-5">
          <div>
            <label htmlFor="cred-summary" className="block text-sm font-medium text-text-primary mb-1.5">
              Summary <span className="text-text-accent">*</span>
            </label>
            <input
              id="cred-summary"
              autoFocus
              value={summary}
              maxLength={CREDENTIAL_LIMITS.summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="e.g., MT5 Server"
              aria-invalid={!!errors.summary}
              className={clsx(textInput, errors.summary && "border-status-offline")}
            />
            {errors.summary && <p className="mt-1 text-[13px] text-status-offline">{errors.summary}</p>}
          </div>

          <fieldset>
            <div className="flex items-center justify-between mb-2">
              <legend className="text-sm font-medium text-text-primary">Dynamic Fields</legend>
              <button
                type="button"
                onClick={() => setRows((rs) => [...rs, blankRow()])}
                disabled={rows.length >= CREDENTIAL_LIMITS.fields}
                className={secondaryButton}
              >
                <Plus size={14} aria-hidden /> Add Field
              </button>
            </div>
            <ul className="space-y-2">
              {rows.map((r, i) => {
                const err = errors.rows[r.key];
                const label = r.name.trim() || `field ${i + 1}`;
                return (
                  <li key={r.key} className="flex flex-wrap sm:flex-nowrap items-start gap-2">
                    <div className="w-full sm:w-2/5">
                      <input
                        value={r.name}
                        maxLength={CREDENTIAL_LIMITS.fieldName}
                        onChange={(e) => patchRow(r.key, { name: e.target.value })}
                        placeholder="e.g., Username"
                        aria-label={`Field ${i + 1} name`}
                        aria-invalid={!!err?.name}
                        className={clsx(textInput, err?.name && "border-status-offline")}
                      />
                      {err?.name && <p className="mt-1 text-[13px] text-status-offline">{err.name}</p>}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="relative">
                        <input
                          value={r.value}
                          type={r.isSecret && !r.show ? "password" : "text"}
                          autoComplete="off"
                          spellCheck={false}
                          maxLength={CREDENTIAL_LIMITS.fieldValue}
                          onChange={(e) => patchRow(r.key, { value: e.target.value })}
                          placeholder="Value"
                          aria-label={`Field ${i + 1} value`}
                          aria-invalid={!!err?.value}
                          className={clsx(textInput, "font-mono", r.isSecret && "pr-9", err?.value && "border-status-offline")}
                        />
                        {r.isSecret && (
                          <button
                            type="button"
                            onClick={() => patchRow(r.key, { show: !r.show })}
                            aria-label={r.show ? `Hide ${label} value` : `Show ${label} value`}
                            aria-pressed={r.show}
                            className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-text-tertiary hover:text-text-primary"
                          >
                            {r.show ? <EyeOff size={16} /> : <Eye size={16} />}
                          </button>
                        )}
                      </div>
                      {err?.value && <p className="mt-1 text-[13px] text-status-offline">{err.value}</p>}
                    </div>
                    <label className="shrink-0 h-10 inline-flex items-center gap-1.5 text-sm text-text-secondary cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={r.isSecret}
                        onChange={(e) => patchRow(r.key, { isSecret: e.target.checked, secretTouched: true })}
                        aria-label={`Mark ${label} as secret`}
                        className="accent-[var(--text-accent)] w-4 h-4 cursor-pointer"
                      />
                      Secret
                    </label>
                    <button
                      type="button"
                      onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                      aria-label={`Remove field ${i + 1}`}
                      className="shrink-0 h-10 w-10 inline-flex items-center justify-center rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
                    >
                      <X size={18} />
                    </button>
                  </li>
                );
              })}
            </ul>
            {rows.length === 0 && <p className="text-sm text-text-tertiary">No fields yet. Add one above.</p>}
          </fieldset>

          {errors.form && (
            <p role="alert" className="text-sm text-status-offline">
              {errors.form}
            </p>
          )}
        </form>
      </Modal>
      {confirmDialog}
    </>
  );
}
