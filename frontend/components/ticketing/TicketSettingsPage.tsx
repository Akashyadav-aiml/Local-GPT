"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useAuth } from "@/components/AuthGate";
import { TicketingAdminNav } from "@/components/ticketing/TicketingAdminNav";
import { fmtDuration } from "@/components/tickets/TicketBits";
import { apiFailure } from "@/lib/employees";
import {
  PRIORITIES,
  PRIORITY_LABEL,
  getTicketSettings,
  saveTicketSettings,
  type TicketPriority,
  type TicketSettings,
} from "@/lib/ticketing";

type Field = "open" | "close" | "ask";
const SLA_MAX = 43_200;
const SLA_DEFAULT: Record<TicketPriority, number> = { urgent: 30, high: 60, normal: 240, low: 1440 };

const FIELDS: { key: Field; title: string; help: string }[] = [
  {
    key: "open",
    title: "Opens a ticket",
    help: "A portal reply to a client's message containing one of these opens a ticket for whoever sent it.",
  },
  {
    key: "close",
    title: "Work finished (never opens)",
    help: "Replies like \"done\" never close a ticket: close it by hand with Close ticket on the Tickets page. A reply with one of these words never opens a ticket either, even with an open word in it (\"done, noted\").",
  },
  {
    key: "ask",
    title: "Asking for information",
    help: "Never opens anything, even with an open word in it. Any message ending in \"?\" counts too.",
  },
];

const toText = (s: TicketSettings) =>
  Object.fromEntries(FIELDS.map((f) => [f.key, s[f.key].join("\n")])) as Record<Field, string>;
const toList = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const toSlaText = (s: TicketSettings) =>
  Object.fromEntries(PRIORITIES.map((p) => [p, String(s.sla?.[p] ?? SLA_DEFAULT[p])])) as Record<TicketPriority, string>;
/** Whole minutes 1..43200, else null. */
function slaMinutes(v: string): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= SLA_MAX ? n : null;
}

/** /ticketing/settings — the phrase lists the ticket engine reads, and the SLA times. Admins only. */
export default function TicketSettingsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [text, setText] = useState<Record<Field, string> | null>(null);
  const [sla, setSla] = useState<Record<TicketPriority, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    getTicketSettings()
      .then((s) => {
        setText(toText(s));
        setSla(toSlaText(s));
      })
      .catch((e) => setError(apiFailure(e, "Couldn't load the settings.").message));
  }, [isAdmin]);

  if (user && !isAdmin) {
    return <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">Ticketing settings are for admins only.</div>;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!text || !sla) return;
    const minutes = Object.fromEntries(PRIORITIES.map((p) => [p, slaMinutes(sla[p])])) as Record<TicketPriority, number | null>;
    const bad = PRIORITIES.find((p) => minutes[p] == null);
    if (bad) {
      setError(`${PRIORITY_LABEL[bad]} SLA must be a whole number of minutes from 1 to ${SLA_MAX}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await saveTicketSettings({
        open: toList(text.open),
        close: toList(text.close),
        ask: toList(text.ask),
        sla: minutes as Record<TicketPriority, number>,
      });
      setText(toText(saved));
      setSla(toSlaText(saved));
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

      {!text || !sla ? (
        !error && <div className="h-64 rounded-xl bg-bg-surface border border-border-subtle animate-pulse" aria-hidden />
      ) : (
        <form onSubmit={save}>
          <div className="grid gap-4 md:grid-cols-3">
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
          <div className="mt-4 bg-bg-surface border border-border-subtle rounded-xl p-4">
            <h2 className="text-sm font-semibold text-text-primary">SLA times</h2>
            <p className="text-xs text-text-tertiary mt-1 mb-3">
              Minutes from when the client wrote (or the ticket opened) until it should be done, by priority. Changes apply
              to new tickets and priority changes.
            </p>
            <div className="grid gap-3 grid-cols-2 md:grid-cols-4">
              {PRIORITIES.map((p) => {
                const m = slaMinutes(sla[p]);
                return (
                  <div key={p}>
                    <label htmlFor={`ticket-sla-${p}`} className="block text-xs font-semibold text-text-secondary mb-1">
                      {PRIORITY_LABEL[p]}
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id={`ticket-sla-${p}`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={SLA_MAX}
                        step={1}
                        value={sla[p]}
                        onChange={(e) => setSla({ ...sla, [p]: e.target.value })}
                        aria-invalid={m == null}
                        className="w-full min-w-0 text-sm tabular-nums rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent"
                      />
                      <span className="text-xs text-text-tertiary shrink-0">min</span>
                    </div>
                    <p className="mt-1 text-xs text-text-tertiary tabular-nums">
                      {m == null ? `1 to ${SLA_MAX}` : fmtDuration(m * 60_000)}
                    </p>
                  </div>
                );
              })}
            </div>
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
