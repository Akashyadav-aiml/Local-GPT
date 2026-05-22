"use client";
import { useState } from "react";
import Link from "next/link";
import { Building2, Users, Activity, ChevronRight, Wrench } from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { postJSON } from "@/lib/api";
import { notify } from "@/lib/notify";
import { useCompanySession } from "@/lib/company-session";
import { useRepairState } from "@/lib/hooks/useRepairState";

const CARDS = [
  {
    href: "/admin/users",
    Icon: Users,
    title: "Portal users",
    body: "Roles, enable/disable, password reset.",
  },
  {
    href: "/admin/departments",
    Icon: Building2,
    title: "Departments",
    body: "Create, rename, archive org units.",
  },
  {
    href: "/admin/presence",
    Icon: Activity,
    title: "Presence",
    body: "Live online/away/offline + status history.",
  },
];

export default function AdminSettingsPage() {
  const { user } = useAuth();
  if (user && user.role !== "admin") {
    return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;
  }
  return (
    <div className="max-w-4xl mx-auto px-6 py-8">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Admin settings</h1>
        <p className="text-sm text-text-tertiary mt-1">
          Setup screens that don't need daily attention. Day-to-day work lives in the main nav.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {CARDS.map(({ href, Icon, title, body }) => (
          <Link
            key={href}
            href={href}
            className="group bg-bg-surface border border-border-subtle rounded-lg p-5 hover:bg-bg-elevated transition-colors flex items-start gap-3"
          >
            <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent group-hover:text-text-accent">
              <Icon size={18} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-text-primary flex items-center justify-between gap-2">
                {title}
                <ChevronRight
                  size={14}
                  className="text-text-tertiary group-hover:text-text-primary transition-colors"
                />
              </div>
              <div className="text-xs text-text-tertiary mt-1">{body}</div>
            </div>
          </Link>
        ))}
      </div>

      <div className="mt-8">
        <h2 className="text-sm font-semibold text-text-primary">Maintenance</h2>
        <p className="text-xs text-text-tertiary mt-1 mb-3">
          One-off cleanup actions. Safe to run anytime.
        </p>
        <RepairNamesAction />
      </div>
    </div>
  );
}

/**
 * Admin action: backfill historical sender names. POSTs to the admin route,
 * then watches `repair:progress`/`repair:complete` over the socket to render a
 * live "Repairing… N/M" strip. The backend emits `history_updated` on finish,
 * so any open chat relabels with no manual reload.
 */
function RepairNamesAction() {
  const { state: company } = useCompanySession();
  const sessionId = company.sessionId;
  const repair = useRepairState(sessionId);
  const [busy, setBusy] = useState(false);

  async function onRepair() {
    if (busy || repair.active) return;
    setBusy(true);
    try {
      const r = await postJSON<{ ok: boolean; candidates: number }>(
        "/api/wa/company/repair-names",
        {}
      );
      notify.success(
        r.candidates
          ? `Repairing ${r.candidates} contact${r.candidates === 1 ? "" : "s"}…`
          : "No names need repair"
      );
    } catch (e: any) {
      if (e?.status === 409) notify.info("A repair or sync is already running");
      else if (e?.status === 429) notify.info("Please wait before retrying");
      else if (e?.status === 503) notify.error("WhatsApp is not paired yet");
      else notify.error(e?.message || "Repair failed");
    } finally {
      // Brief lock so a double-click doesn't fire twice before the strip shows.
      setTimeout(() => setBusy(false), 2000);
    }
  }

  return (
    <div className="bg-bg-surface border border-border-subtle rounded-lg p-5 flex items-start gap-3">
      <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent">
        <Wrench size={18} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-text-primary">Repair historical names</div>
        <div className="text-xs text-text-tertiary mt-1">
          Resolve old group/incoming messages that still show “Unknown” by backfilling
          sender names from message history.
        </div>
        {repair.active ? (
          <div className="mt-3 inline-flex items-center gap-2 text-[12px] text-text-tertiary">
            <span className="relative inline-flex h-2 w-2 shrink-0">
              <span className="absolute inset-0 rounded-full bg-status-online opacity-60 animate-ping" />
              <span className="relative rounded-full h-2 w-2 bg-status-online" />
            </span>
            <span>
              Repairing…{" "}
              <span className="text-text-primary tabular-nums">{repair.repaired}</span>
              <span className="text-text-tertiary">/{repair.candidates}</span>
            </span>
          </div>
        ) : (
          <button
            type="button"
            onClick={onRepair}
            disabled={busy || !sessionId}
            className="mt-3 h-9 inline-flex items-center gap-2 px-3 rounded-md border border-border-subtle bg-bg-elevated text-sm text-text-primary hover:bg-bg-surface disabled:opacity-60 transition-colors"
          >
            <Wrench size={14} />
            {busy ? "Starting…" : "Repair names"}
          </button>
        )}
      </div>
    </div>
  );
}
