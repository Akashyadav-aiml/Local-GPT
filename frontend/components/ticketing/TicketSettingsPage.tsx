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

const SLA_MAX = 43_200;
const SLA_DEFAULT: Record<TicketPriority, number> = { urgent: 30, high: 60, normal: 240, low: 1440 };

const toSlaText = (s: TicketSettings) =>
  Object.fromEntries(PRIORITIES.map((p) => [p, String(s.sla?.[p] ?? SLA_DEFAULT[p])])) as Record<TicketPriority, string>;
/** Whole minutes 1..43200, else null. */
function slaMinutes(v: string): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= SLA_MAX ? n : null;
}

/** /ticketing/settings — the SLA times. Admins only. Tickets open and close only by hand. */
export default function TicketSettingsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [sla, setSla] = useState<Record<TicketPriority, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    getTicketSettings()
      .then((s) => setSla(toSlaText(s)))
      .catch((e) => setError(apiFailure(e, "Couldn't load the settings.").message));
  }, [isAdmin]);

  if (user && !isAdmin) {
    return <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">Ticketing settings are for admins only.</div>;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!sla) return;
    const minutes = Object.fromEntries(PRIORITIES.map((p) => [p, slaMinutes(sla[p])])) as Record<TicketPriority, number | null>;
    const bad = PRIORITIES.find((p) => minutes[p] == null);
    if (bad) {
      setError(`${PRIORITY_LABEL[bad]} SLA must be a whole number of minutes from 1 to ${SLA_MAX}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await saveTicketSettings({ sla: minutes as Record<TicketPriority, number> });
      setSla(toSlaText(saved));
      toast.success("Settings saved.");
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
          Tickets open only by hand (Open ticket in a chat message&rsquo;s menu, or New ticket) and close only with
          Close ticket. Nothing typed in the chat opens or closes one.
        </p>
      </div>

      {error && (
        <div className="mb-4 text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
          {error}
        </div>
      )}

      {!sla ? (
        !error && <div className="h-40 rounded-xl bg-bg-surface border border-border-subtle animate-pulse" aria-hidden />
      ) : (
        <form onSubmit={save}>
          <div className="bg-bg-surface border border-border-subtle rounded-xl p-4">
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
