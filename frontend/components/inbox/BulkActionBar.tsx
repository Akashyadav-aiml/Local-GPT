"use client";

/**
 * Floating action bar shown above the chat list when multi-select mode
 * is active. Issues bulk operations to /api/wa/company/support/chats/bulk
 * which transacts the entire batch — partial failures roll the whole
 * batch back.
 */

import { useEffect, useState } from "react";
import { Lock, Unlock, CheckCircle2, Tag, X } from "lucide-react";

import { getJSON, postJSON } from "@/lib/api";
import type { ChatTag } from "@/lib/types";

export default function BulkActionBar({
  selectedIds,
  onCleared,
  onRefetch,
}: {
  selectedIds: Set<string>;
  onCleared: () => void;
  onRefetch: () => void;
}) {
  const [tags, setTags] = useState<ChatTag[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    getJSON<ChatTag[]>("/api/wa/company/support/tags")
      .then(setTags)
      .catch(() => {});
  }, []);

  const n = selectedIds.size;
  if (n === 0) {
    return (
      <div className="px-3 py-2 bg-text-accent/10 border-b border-text-accent/30 text-[12.5px] text-text-primary flex items-center gap-2">
        <span>Tap chats to select.</span>
        <button onClick={onCleared} className="ml-auto text-text-tertiary hover:text-text-primary inline-flex items-center gap-1">
          <X size={12} /> Done
        </button>
      </div>
    );
  }

  async function run(op: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await postJSON<{ ok: boolean; touched: number }>(
        "/api/wa/company/support/chats/bulk",
        { chatIds: [...selectedIds], op, ...extra }
      );
      setMsg(`${op} → ${r.touched} chats`);
      onRefetch();
      // Clear selection after a successful bulk action so we don't keep
      // applying ops to the same set by mistake.
      onCleared();
    } catch (e: any) {
      setMsg(e?.body?.error || e?.message || "failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="px-3 py-2 bg-text-accent/10 border-b border-text-accent/30 text-[12.5px] text-text-primary flex items-center gap-1.5 flex-wrap">
      <span className="font-semibold">{n} selected</span>
      <button
        type="button"
        disabled={busy}
        onClick={() => run("claim")}
        className="px-2 py-1 rounded-md bg-bg-surface border border-border-subtle hover:bg-bg-elevated disabled:opacity-50 inline-flex items-center gap-1"
      >
        <Lock size={11} /> Claim
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => run("release")}
        className="px-2 py-1 rounded-md bg-bg-surface border border-border-subtle hover:bg-bg-elevated disabled:opacity-50 inline-flex items-center gap-1"
      >
        <Unlock size={11} /> Release
      </button>
      <div className="relative">
        <button
          type="button"
          disabled={busy}
          onClick={() => setStatusOpen((v) => !v)}
          className="px-2 py-1 rounded-md bg-bg-surface border border-border-subtle hover:bg-bg-elevated disabled:opacity-50 inline-flex items-center gap-1"
        >
          <CheckCircle2 size={11} /> Status…
        </button>
        {statusOpen && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setStatusOpen(false)} />
            <ul className="absolute z-40 mt-1 left-0 min-w-[140px] max-w-[calc(100vw-1.5rem)] bg-bg-surface border border-border-subtle rounded-md shadow-lg py-1">
              {["open", "in_progress", "resolved", "closed"].map((s) => (
                <li key={s}>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusOpen(false);
                      run("status", { status: s });
                    }}
                    className="w-full text-left px-3 py-1.5 text-[12px] text-text-primary hover:bg-bg-elevated"
                  >
                    {s.replace("_", " ")}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="relative">
        <button
          type="button"
          disabled={busy || tags.length === 0}
          onClick={() => setTagOpen((v) => !v)}
          className="px-2 py-1 rounded-md bg-bg-surface border border-border-subtle hover:bg-bg-elevated disabled:opacity-50 inline-flex items-center gap-1"
          title={tags.length === 0 ? "Create tags in /admin/tags first" : "Add tag"}
        >
          <Tag size={11} /> Tag…
        </button>
        {tagOpen && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setTagOpen(false)} />
            <ul className="absolute z-40 mt-1 left-0 min-w-[160px] max-w-[calc(100vw-1.5rem)] bg-bg-surface border border-border-subtle rounded-md shadow-lg py-1 max-h-[240px] overflow-y-auto">
              {tags.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setTagOpen(false);
                      run("tag", { tagId: t.id });
                    }}
                    className="w-full text-left px-3 py-1.5 text-[12px] text-text-primary hover:bg-bg-elevated"
                  >
                    {t.name}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {msg && <span className="text-text-tertiary text-[11px]">{msg}</span>}
      <button
        type="button"
        onClick={onCleared}
        className="ml-auto text-text-tertiary hover:text-text-primary inline-flex items-center gap-1"
      >
        <X size={12} /> Done
      </button>
    </div>
  );
}
