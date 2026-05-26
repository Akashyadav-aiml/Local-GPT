"use client";

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import clsx from "clsx";

import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";
import type { ChatTag } from "@/lib/types";

const COLORS = [
  "gray", "red", "orange", "yellow", "green", "blue", "purple", "pink",
] as const;

const SWATCH: Record<string, string> = {
  gray: "bg-bg-elevated",
  red: "bg-status-error",
  orange: "bg-status-warning",
  yellow: "bg-yellow-500",
  green: "bg-status-online",
  blue: "bg-text-accent",
  purple: "bg-purple-500",
  pink: "bg-pink-500",
};

export default function TagsAdminPage() {
  const { user } = useAuth();
  const [tags, setTags] = useState<ChatTag[]>([]);
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>("gray");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const r = await getJSON<ChatTag[]>("/api/wa/company/support/tags");
      setTags(r);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    }
  }

  useEffect(() => {
    load();
  }, []);

  if (user && user.role !== "admin") {
    return (
      <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">
        Admin only.
      </div>
    );
  }

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await postJSON("/api/wa/company/support/tags", { name: name.trim(), color });
      setName("");
      setColor("gray");
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "create failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: number) {
    if (!confirm("Delete this tag from every chat?")) return;
    try {
      await fetch(`/api/wa/company/support/tags/${id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "X-CSRF-Token":
            (typeof document !== "undefined" &&
              document.cookie
                .split("; ")
                .find((c) => c.startsWith("portal_csrf="))
                ?.slice(12)) ||
            "",
        },
      });
      await load();
    } catch {}
  }

  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">
          Chat tags
        </h1>
        <p className="text-sm text-text-tertiary mt-1">
          Labels for the shared inbox. Apply tags via the multi-select bulk
          action or the per-chat menu. Deleting a tag removes it from every
          chat it&apos;s applied to.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg p-4 mb-5">
        <div className="text-sm font-semibold text-text-primary mb-2">
          Create a tag
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 60))}
            placeholder="e.g. VIP, lead, urgent"
            className="flex-1 min-w-[200px] text-[13.5px] rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
          />
          <div className="flex items-center gap-1">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                className={clsx(
                  "w-6 h-6 rounded-full border-2 transition",
                  SWATCH[c],
                  color === c
                    ? "border-text-accent scale-110"
                    : "border-border-subtle"
                )}
                title={c}
                aria-label={c}
              />
            ))}
          </div>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={create}
            className="text-sm px-3 py-1.5 rounded-md bg-status-online text-text-primary font-medium hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1"
          >
            <Plus size={14} /> Add
          </button>
        </div>
        {err && <div className="mt-2 text-xs text-status-error">{err}</div>}
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg divide-y divide-border-subtle">
        {tags.length === 0 ? (
          <div className="px-4 py-6 text-center text-text-tertiary text-sm">
            No tags yet.
          </div>
        ) : (
          tags.map((t) => (
            <div
              key={t.id}
              className="px-4 py-3 flex items-center gap-3"
            >
              <span
                className={clsx(
                  "w-3 h-3 rounded-full",
                  SWATCH[t.color] || SWATCH.gray
                )}
              />
              <span className="flex-1 text-sm text-text-primary font-medium">
                {t.name}
              </span>
              <button
                type="button"
                onClick={() => remove(t.id)}
                className="text-text-tertiary hover:text-status-error"
                title="Delete tag"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
