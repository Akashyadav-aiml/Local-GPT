"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { TicketingAdminNav } from "@/components/ticketing/TicketingAdminNav";
import { apiFailure } from "@/lib/employees";
import { getTicketSettings, saveTicketSettings, type TicketSettings } from "@/lib/ticketing";

type Field = keyof TicketSettings;

const FIELDS: { key: Field; title: string; help: string }[] = [
  {
    key: "open",
    title: "Opens a ticket",
    help: "A portal reply to a client's message containing one of these opens a ticket for whoever sent it.",
  },
  {
    key: "close",
    title: "Closes a ticket",
    help: "As a reply to the client's message (or to the \"checking\"), closes that ticket; as a plain message, closes the sender's newest open ticket in that group.",
  },
  {
    key: "ask",
    title: "Asking for information",
    help: "Never opens or closes anything, even with an open or close word in it. Any message ending in \"?\" counts too.",
  },
  {
    key: "categories",
    title: "Categories",
    help: "The choices in a ticket's Category menu.",
  },
];

const toText = (s: TicketSettings) =>
  Object.fromEntries(FIELDS.map((f) => [f.key, s[f.key].join("\n")])) as Record<Field, string>;
const toList = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/** /ticketing/settings — the phrase lists the ticket engine reads, and the categories. Admins only. */
export default function TicketSettingsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [text, setText] = useState<Record<Field, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    getTicketSettings()
      .then((s) => setText(toText(s)))
      .catch((e) => setError(apiFailure(e, "Couldn't load the settings.").message));
  }, [isAdmin]);

  if (user && !isAdmin) {
    return <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">Ticketing settings are for admins only.</div>;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveTicketSettings({
        open: toList(text.open),
        close: toList(text.close),
        ask: toList(text.ask),
        categories: toList(text.categories),
      });
      setText(toText(saved));
      toast.success("Settings saved. The next replies use them.");
    } catch (err) {
      setError(apiFailure(err, "Couldn't save the settings.").message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <TicketingAdminNav />
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Ticket settings</h1>
        <p className="text-sm text-text-tertiary mt-1 max-w-2xl">
          One phrase per line. Matching ignores capitals and punctuation and needs whole words (&ldquo;done&rdquo; never
          matches &ldquo;undone&rdquo;). Only replies sent from the portal in tagged groups count.
        </p>
      </div>

      {error && (
        <div className="mb-4 text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
          {error}
        </div>
      )}

      {!text ? (
        !error && <div className="h-64 rounded-xl bg-bg-surface border border-border-subtle animate-pulse" aria-hidden />
      ) : (
        <form onSubmit={save}>
          <div className="grid gap-4 md:grid-cols-2">
            {FIELDS.map((f) => (
              <div key={f.key} className="bg-bg-surface border border-border-subtle rounded-xl p-4">
                <label htmlFor={`ticket-${f.key}`} className="text-sm font-semibold text-text-primary">
                  {f.title}
                </label>
                <p className="text-xs text-text-tertiary mt-1 mb-2">{f.help}</p>
                <textarea
                  id={`ticket-${f.key}`}
                  value={text[f.key]}
                  onChange={(e) => setText({ ...text, [f.key]: e.target.value })}
                  rows={8}
                  spellCheck={false}
                  className="w-full text-sm font-mono rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
                />
              </div>
            ))}
          </div>
          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg text-sm bg-text-accent hover:opacity-90 text-bg-base font-semibold disabled:opacity-50"
            >
              Save
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
