"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/components/AuthGate";
import PresenceCard from "@/components/PresenceCard";
import { API, getJSON, patchJSON, postForm } from "@/lib/api";
import type { Employee } from "@/lib/types";
import { Skeleton } from "@/components/ui/Skeleton";

export default function MyProfilePage() {
  const { user } = useAuth();
  const [emp, setEmp] = useState<Employee | null>(null);
  const [phone, setPhone] = useState("");
  const [bio, setBio] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [bust, setBust] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [missing, setMissing] = useState(false);

  async function load() {
    // Skip the employee-profile fetch when /api/auth/me already told us there
    // isn't one (typically the bootstrap admin). Avoids a noisy 404 in the
    // Network tab and the same UX as the legacy fallback below.
    if (user && user.hasEmployeeProfile === false) {
      setMissing(true);
      return;
    }
    try {
      const r = await getJSON<Employee>("/api/employees/me");
      setEmp(r);
      setPhone(r.phone || "");
      setBio(r.bio || "");
      setMissing(false);
    } catch (e: any) {
      if (e?.status === 404) {
        setMissing(true);
      } else {
        setMsg({ kind: "err", text: e?.body?.error || "load failed" });
      }
    }
  }

  useEffect(() => {
    if (!user) return;
    load();
  }, [user?.id, user?.hasEmployeeProfile]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await patchJSON<Employee>("/api/employees/me", { phone, bio });
      setEmp(r);
      setMsg({ kind: "ok", text: "Saved." });
    } catch (e: any) {
      setMsg({ kind: "err", text: e?.body?.error || e?.message || "save failed" });
    } finally {
      setBusy(false);
    }
  }

  async function uploadPhoto(file: File) {
    setBusy(true);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append("photo", file);
      const r = await postForm<Employee>("/api/employees/me/photo", fd);
      setEmp(r);
      setBust(Date.now());
      setMsg({ kind: "ok", text: "Photo updated." });
    } catch (e: any) {
      setMsg({ kind: "err", text: e?.body?.error || e?.message || "upload failed" });
    } finally {
      setBusy(false);
    }
  }

  if (missing) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-8">
        <div className="bg-[var(--gold-hover)] border border-border-subtle rounded-md p-4 text-text-accent">
          You don&apos;t have an employee profile yet. Ask an admin to attach one.
        </div>
      </div>
    );
  }

  if (!user || !emp)
    return (
      <div className="max-w-2xl mx-auto px-6 py-8 space-y-4">
        {/* Skeleton mirrors the profile layout: title, presence card, then the
            avatar + form card. */}
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-20 w-full rounded-lg" />
        <div className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-6">
          <div className="flex items-center gap-4">
            <Skeleton className="w-16 h-16 rounded-full shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-3 w-56" />
              <Skeleton className="h-3 w-24" />
            </div>
          </div>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-9 w-full" />
            </div>
            <div className="space-y-1.5">
              <Skeleton className="h-3 w-12" />
              <Skeleton className="h-24 w-full" />
            </div>
            <div className="flex justify-end">
              <Skeleton className="h-9 w-28" />
            </div>
          </div>
        </div>
      </div>
    );

  return (
    <div className="max-w-2xl mx-auto px-6 py-8 space-y-4">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight">My profile</h1>

      <PresenceCard />

      <div className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-6">
        <div className="flex items-center gap-4">
          <Avatar userId={emp.user_id} photoUrl={emp.photo_url} name={emp.name} bust={bust} />
          <div className="flex-1">
            <div className="font-semibold text-text-primary">{emp.name}</div>
            <div className="text-sm text-text-tertiary mt-0.5">{emp.email}</div>
            <button
              onClick={() => fileInput.current?.click()}
              className="text-xs text-text-accent hover:underline mt-2 font-medium"
            >
              Change photo
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadPhoto(f);
                e.target.value = "";
              }}
            />
          </div>
        </div>

        <form onSubmit={save} className="space-y-4">
          <Field label="Phone">
            <input value={phone} onChange={(e) => setPhone(e.target.value)} className="input" />
          </Field>
          <Field label="Bio">
            <textarea value={bio} onChange={(e) => setBio(e.target.value)} rows={5} maxLength={2000} className="input" />
          </Field>
          {msg && (
            <div
              className={
                "text-sm p-3 rounded-md border " +
                (msg.kind === "ok"
                  ? "bg-[var(--gold-hover)] border-border-subtle text-text-accent"
                  : "bg-[var(--gold-hover)] border-border-subtle text-text-accent")
              }
            >
              {msg.text}
            </div>
          )}
          <div className="flex justify-end">
            <button type="submit" disabled={busy} className="px-4 py-2 bg-text-accent hover:opacity-90 text-bg-base font-medium rounded-md disabled:opacity-60">
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </form>

        <div className="border-t border-border-subtle pt-4 space-y-2">
          <div className="text-xs space-y-1">
            <div className="text-text-tertiary">
              <span className="text-text-disabled">This session started:</span>{" "}
              {user.sessionStartedAt ? new Date(user.sessionStartedAt).toLocaleString() : "—"}
            </div>
            <div className="text-text-tertiary">
              <span className="text-text-disabled">Previous login:</span>{" "}
              {user.previousLoginAt ? new Date(user.previousLoginAt).toLocaleString() : "first sign-in"}
              {user.previousLoginIp ? ` · from ${user.previousLoginIp}` : ""}
            </div>
          </div>
          <Link href="/me/change-password" className="text-sm text-text-accent hover:underline font-medium">
            Change my password
          </Link>
        </div>
      </div>

      <style jsx>{`
        :global(.input) {
          width: 100%;
          padding: 0.5rem 0.75rem;
          border-radius: 6px;
          border: 1px solid var(--border-subtle);
          background: var(--bg-base);
          color: var(--text-primary);
          outline: none;
        }
        :global(.input::placeholder) {
          color: var(--text-disabled);
        }
        :global(.input:focus) {
          border-color: var(--text-accent);
          box-shadow: var(--focus-ring);
        }
      `}</style>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5">{label}</div>
      {children}
    </label>
  );
}

function Avatar({ userId, photoUrl, name, bust }: { userId: number; photoUrl: string | null; name: string; bust: number }) {
  const src = photoUrl ? `${API}/api/employees/${userId}/photo?b=${bust}` : null;
  return src ? (
    <img src={src} alt={name} className="w-16 h-16 rounded-full object-cover border border-border-subtle" />
  ) : (
    <div className="w-16 h-16 rounded-full bg-bg-elevated text-text-secondary flex items-center justify-center font-semibold border border-border-subtle">
      {name.split(/\s+/).map((s) => s[0]).slice(0, 2).join("").toUpperCase()}
    </div>
  );
}
