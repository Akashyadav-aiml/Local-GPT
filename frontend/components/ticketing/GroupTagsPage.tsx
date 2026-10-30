"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { Check, Pencil, Plus, Search, Tags, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { useConfirm } from "@/components/ConfirmDialog";
import { ROLE_SWATCH } from "@/components/employees/RolePill";
import { TagPill } from "@/components/ticketing/TagPill";
import { TicketingAdminNav } from "@/components/ticketing/TicketingAdminNav";
import { apiFailure, ROLE_COLORS } from "@/lib/employees";
import {
  addGroupsToTag,
  createGroupTag,
  deleteGroupTag,
  getTicketingConfig,
  listAvailableGroups,
  listGroupTags,
  removeGroupFromTag,
  updateGroupTag,
  type AvailableGroup,
  type GroupTag,
  type TagColor,
} from "@/lib/ticketing";

const INPUT =
  "w-full text-sm rounded-md bg-bg-base border text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled";
const CARD = "bg-bg-surface border border-border-subtle rounded-xl";
const PRIMARY_BTN =
  "inline-flex items-center justify-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity disabled:opacity-50";
const GHOST_BTN =
  "px-3 py-1.5 rounded-md text-sm border border-border-subtle text-text-secondary hover:bg-bg-elevated hover:text-text-primary transition-colors";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Draft = { name: string; description: string; color: TagColor };
const EMPTY: Draft = { name: "", description: "", color: "gray" };

/**
 * /ticketing/tags — admins gather each client's WhatsApp groups under one tag
 * (four CentFX groups → "CentFX"). A group is in one tag at most. Nothing
 * here appears in the chat screens.
 */
export default function GroupTagsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [tags, setTags] = useState<GroupTag[] | null>(null);
  const [available, setAvailable] = useState<AvailableGroup[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const [t, a] = await Promise.all([listGroupTags(), listAvailableGroups()]);
      setTags(t);
      setAvailable(a);
      setLoadError(null);
      setSelectedId((cur) => (cur != null && t.some((x) => x.id === cur) ? cur : (t[0]?.id ?? null)));
    } catch (e) {
      setLoadError(apiFailure(e, "Couldn't load the group tags.").message);
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    getTicketingConfig()
      .then((c) => {
        setEnabled(c.enabled);
        if (c.enabled) void load();
      })
      .catch((e) => setLoadError(apiFailure(e, "Couldn't reach the server.").message));
  }, [isAdmin, load]);

  if (user && !isAdmin) return <Notice>Group tags are for admins only.</Notice>;
  if (enabled === false) {
    return (
      <Notice>
        Ticketing is turned off. Set <code className="text-text-primary">TICKETING_ENABLED=1</code> in{" "}
        <code className="text-text-primary">backend/.env</code> and restart the backend.
      </Notice>
    );
  }

  const selected = tags?.find((t) => t.id === selectedId) ?? null;

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <TicketingAdminNav />
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Group tags</h1>
        <p className="text-sm text-text-tertiary mt-1 max-w-2xl">
          One tag per client. Put all of a client&apos;s WhatsApp groups in its tag; a group can be in one tag only.
          Tags are for ticketing and never show in the chat.
        </p>
      </div>

      {loadError && (
        <div className="mb-4 text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
          {loadError}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)] items-start">
        <div className="space-y-4">
          <NewTagForm
            onCreated={async (tag) => {
              setSelectedId(tag.id);
              await load();
            }}
          />
          <TagList tags={tags} selectedId={selectedId} onSelect={setSelectedId} />
        </div>

        {selected ? (
          <TagDetail
            key={selected.id}
            tag={selected}
            available={available}
            anyTagged={tags?.some((t) => t.groups.length > 0) ?? false}
            onChanged={load}
          />
        ) : (
          tags && (
            <div className={clsx(CARD, "px-6 py-12 text-center text-sm text-text-tertiary")}>
              {tags.length === 0
                ? "Make your first tag on the left, then add that client's groups to it."
                : "Pick a tag to see and change its groups."}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">{children}</div>;
}

function ColorChoice({ value, onChange }: { value: TagColor; onChange: (c: TagColor) => void }) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap" role="radiogroup" aria-label="Tag colour">
      {ROLE_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          aria-label={c}
          title={c}
          onClick={() => onChange(c)}
          className={clsx(
            "w-6 h-6 rounded-full border-2 transition",
            ROLE_SWATCH[c],
            value === c ? "border-text-accent scale-110" : "border-border-subtle"
          )}
        />
      ))}
    </div>
  );
}

function NewTagForm({ onCreated }: { onCreated: (tag: GroupTag) => Promise<void> }) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [error, setError] = useState<{ field: string | null; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const tag = await createGroupTag({
        name: draft.name.trim(),
        color: draft.color,
        description: draft.description.trim() || null,
      });
      setDraft(EMPTY);
      toast.success(`Tag "${tag.name}" added. Now add its groups.`);
      await onCreated(tag);
    } catch (err) {
      setError(apiFailure(err, "Couldn't add the tag."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className={clsx(CARD, "p-4 space-y-2")}>
      <div className="text-sm font-semibold text-text-primary">New tag</div>
      <input
        value={draft.name}
        onChange={(e) => {
          setDraft({ ...draft, name: e.target.value.slice(0, 60) });
          setError(null);
        }}
        placeholder="Client name, e.g. CentFX"
        aria-label="Tag name"
        aria-invalid={error?.field === "name"}
        className={clsx(INPUT, error?.field === "name" ? "border-status-offline" : "border-border-subtle")}
      />
      <input
        value={draft.description}
        onChange={(e) => setDraft({ ...draft, description: e.target.value.slice(0, 200) })}
        placeholder="Description (optional)"
        aria-label="Tag description"
        className={clsx(INPUT, "border-border-subtle")}
      />
      <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
        <ColorChoice value={draft.color} onChange={(color) => setDraft({ ...draft, color })} />
        <button type="submit" disabled={busy || !draft.name.trim()} className={PRIMARY_BTN}>
          <Plus size={14} /> Add tag
        </button>
      </div>
      {error && <div className="text-xs text-status-offline">{error.message}</div>}
    </form>
  );
}

function TagList({
  tags,
  selectedId,
  onSelect,
}: {
  tags: GroupTag[] | null;
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <div className={CARD}>
      <div className="px-4 pt-3 pb-2 text-xs font-semibold uppercase tracking-wide text-text-tertiary">
        Tags{tags ? ` · ${tags.length}` : ""}
      </div>
      {!tags ? (
        <div className="px-4 pb-4 text-sm text-text-tertiary">Loading…</div>
      ) : tags.length === 0 ? (
        <div className="px-4 pb-4 text-sm text-text-tertiary">No tags yet.</div>
      ) : (
        <ul className="pb-2">
          {tags.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => onSelect(t.id)}
                aria-current={t.id === selectedId}
                className={clsx(
                  "w-full flex items-center gap-3 px-4 py-2 text-left transition-colors",
                  t.id === selectedId ? "bg-text-accent/10" : "hover:bg-bg-elevated"
                )}
              >
                <span className="min-w-0 flex-1">
                  <TagPill tag={t} />
                </span>
                <span className="shrink-0 text-xs text-text-tertiary tabular-nums">
                  {plural(t.groups.length, "group")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TagDetail({
  tag,
  available,
  anyTagged,
  onChanged,
}: {
  tag: GroupTag;
  available: AvailableGroup[];
  /** Some tag already holds a group: an empty free list then means "all taken", not "none synced". */
  anyTagged: boolean;
  onChanged: () => Promise<void>;
}) {
  const [confirm, confirmDialog] = useConfirm();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>({ name: tag.name, description: tag.description ?? "", color: tag.color });
  const [editError, setEditError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [removing, setRemoving] = useState<string | null>(null);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? available.filter((g) => g.name.toLowerCase().includes(q)) : available;
  }, [available, query]);

  async function saveEdit() {
    if (!draft.name.trim()) return setEditError("Enter a tag name.");
    setBusy(true);
    setEditError(null);
    try {
      await updateGroupTag(tag.id, {
        name: draft.name.trim(),
        color: draft.color,
        description: draft.description.trim() || null,
      });
      setEditing(false);
      toast.success("Tag saved");
      await onChanged();
    } catch (err) {
      setEditError(apiFailure(err, "Couldn't save the tag.").message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const n = tag.groups.length;
    const ok = await confirm({
      title: `Delete "${tag.name}"?`,
      body:
        n > 0
          ? `Its ${plural(n, "group")} can then go in another tag. No chat or message is changed.`
          : "It has no groups. No chat or message is changed.",
      confirmLabel: "Delete tag",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await deleteGroupTag(tag.id);
      toast.success(`Tag "${tag.name}" deleted`);
      await onChanged();
    } catch (err) {
      toast.error(apiFailure(err, "Couldn't delete the tag.").message);
      setBusy(false);
    }
  }

  async function addPicked() {
    if (!picked.size) return;
    setBusy(true);
    try {
      await addGroupsToTag(tag.id, [...picked]);
      toast.success(`${plural(picked.size, "group")} added to "${tag.name}"`);
      setPicked(new Set());
      setQuery("");
      await onChanged();
    } catch (err) {
      toast.error(apiFailure(err, "Couldn't add the groups.").message);
      setPicked(new Set());
      await onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function takeOut(chatId: string, name: string) {
    setRemoving(chatId);
    try {
      await removeGroupFromTag(tag.id, chatId);
      toast.success(`"${name}" taken out of "${tag.name}"`);
      await onChanged();
    } catch (err) {
      toast.error(apiFailure(err, "Couldn't take the group out.").message);
    } finally {
      setRemoving(null);
    }
  }

  function toggle(chatId: string) {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  }

  return (
    <div className={clsx(CARD, "min-w-0")}>
      <div className="px-5 pt-5 pb-4 border-b border-border-subtle">
        {editing ? (
          <div className="space-y-2">
            <input
              autoFocus
              value={draft.name}
              onChange={(e) => {
                setDraft({ ...draft, name: e.target.value.slice(0, 60) });
                setEditError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveEdit();
                }
                if (e.key === "Escape") setEditing(false);
              }}
              aria-label="Tag name"
              className={clsx(INPUT, editError ? "border-status-offline" : "border-border-subtle")}
            />
            <input
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value.slice(0, 200) })}
              placeholder="Description (optional)"
              aria-label="Tag description"
              className={clsx(INPUT, "border-border-subtle")}
            />
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <ColorChoice value={draft.color} onChange={(color) => setDraft({ ...draft, color })} />
              <div className="flex gap-2">
                <button type="button" onClick={() => setEditing(false)} className={GHOST_BTN}>
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveEdit}
                  disabled={busy}
                  className="px-3 py-1.5 rounded-md text-sm bg-text-accent hover:opacity-90 text-bg-base font-medium disabled:opacity-60"
                >
                  Save
                </button>
              </div>
            </div>
            {editError && <div className="text-xs text-status-offline">{editError}</div>}
          </div>
        ) : (
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <Tags size={16} className="shrink-0 text-text-tertiary" />
                <TagPill tag={tag} />
              </div>
              {tag.description && <p className="text-sm text-text-secondary mt-2">{tag.description}</p>}
            </div>
            <button
              type="button"
              onClick={() => {
                setDraft({ name: tag.name, description: tag.description ?? "", color: tag.color });
                setEditing(true);
              }}
              disabled={busy}
              title="Rename, recolour or describe"
              aria-label={`Edit ${tag.name}`}
              className="shrink-0 p-1.5 rounded-md text-text-tertiary hover:text-text-accent hover:bg-bg-base transition-colors disabled:opacity-40"
            >
              <Pencil size={15} />
            </button>
            <button
              type="button"
              onClick={remove}
              disabled={busy}
              title="Delete tag"
              aria-label={`Delete ${tag.name}`}
              className="shrink-0 p-1.5 rounded-md text-text-tertiary hover:text-status-offline hover:bg-bg-base transition-colors disabled:opacity-40"
            >
              <Trash2 size={15} />
            </button>
          </div>
        )}
      </div>

      <div className="grid md:grid-cols-2 md:divide-x divide-border-subtle">
        <section className="px-5 py-4 min-w-0">
          <h2 className="text-sm font-semibold text-text-primary mb-2">
            Groups in this tag <span className="text-text-tertiary font-normal">· {tag.groups.length}</span>
          </h2>
          {tag.groups.length === 0 ? (
            <p className="text-sm text-text-tertiary py-2">No groups yet. Pick them on the right.</p>
          ) : (
            <ul className="divide-y divide-border-subtle">
              {tag.groups.map((g) => (
                <li key={g.chatId} className="flex items-center gap-2 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm text-text-primary" title={g.name}>
                    {g.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => takeOut(g.chatId, g.name)}
                    disabled={removing === g.chatId}
                    title="Take out of this tag"
                    aria-label={`Take ${g.name} out of ${tag.name}`}
                    className="shrink-0 p-1 rounded-md text-text-tertiary hover:text-status-offline hover:bg-bg-base transition-colors disabled:opacity-40"
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="px-5 py-4 min-w-0 border-t md:border-t-0 border-border-subtle">
          <h2 className="text-sm font-semibold text-text-primary mb-2">Add groups</h2>
          {available.length === 0 ? (
            <p className="text-sm text-text-tertiary py-2">
              {anyTagged
                ? "Every WhatsApp group of the company number is already in a tag."
                : "No WhatsApp groups yet. Link the company number on the Chat page (scan the QR); its groups show up here once they sync."}
            </p>
          ) : (
            <>
              <div className="relative mb-2">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${plural(available.length, "free group")}`}
                  aria-label="Search groups"
                  className={clsx(INPUT, "border-border-subtle pl-8")}
                />
              </div>
              <ul className="max-h-72 overflow-y-auto -mx-1">
                {matches.length === 0 ? (
                  <li className="px-1 py-2 text-sm text-text-tertiary">No group matches.</li>
                ) : (
                  matches.map((g) => {
                    const on = picked.has(g.chatId);
                    return (
                      <li key={g.chatId}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={on}
                          onClick={() => toggle(g.chatId)}
                          className="w-full flex items-center gap-2.5 px-1 py-1.5 rounded-md text-left hover:bg-bg-elevated transition-colors"
                        >
                          <span
                            className={clsx(
                              "shrink-0 w-4 h-4 rounded border flex items-center justify-center",
                              on ? "bg-text-accent border-text-accent text-bg-base" : "border-border-subtle"
                            )}
                          >
                            {on && <Check size={12} strokeWidth={3} />}
                          </span>
                          <span className="min-w-0 truncate text-sm text-text-primary" title={g.name}>
                            {g.name}
                          </span>
                        </button>
                      </li>
                    );
                  })
                )}
              </ul>
              <button
                type="button"
                onClick={addPicked}
                disabled={busy || picked.size === 0}
                className={clsx(PRIMARY_BTN, "w-full mt-3")}
              >
                <Plus size={14} />
                {picked.size ? `Add ${plural(picked.size, "group")} to ${tag.name}` : "Pick groups to add"}
              </button>
            </>
          )}
        </section>
      </div>
      {confirmDialog}
    </div>
  );
}
