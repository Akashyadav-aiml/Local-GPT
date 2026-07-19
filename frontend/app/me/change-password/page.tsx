"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";
import { changePassword } from "@/lib/auth";
import { useAuth } from "@/components/AuthGate";

export default function ChangePasswordPage() {
  const { user, reload } = useAuth();
  const router = useRouter();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState<{ c: boolean; n: boolean; r: boolean }>({ c: false, n: false, r: false });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (next !== confirm) return setErr("new passwords do not match");
    setBusy(true);
    try {
      await changePassword(current, next);
      await reload();
      router.replace("/login");
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "could not change password");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full px-3 py-2 bg-bg-base text-text-primary placeholder:text-text-disabled border border-border-subtle rounded-md focus:outline-none focus:border-text-accent";
  const labelCls = "text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5";

  return (
    <div className="max-w-md mx-auto px-6 py-10">
      <h1 className="text-2xl font-semibold text-text-primary tracking-tight mb-1">Change password</h1>
      <p className="text-sm text-text-tertiary mb-6">
        {user?.mustChangePassword
          ? "You must change your password before continuing."
          : "Set a new password. All other sessions will be signed out."}
      </p>
      <form onSubmit={submit} className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-4">
        <label className="block">
          <div className={labelCls}>Current password</div>
          <PwInput
            value={current}
            onChange={setCurrent}
            visible={show.c}
            onToggle={() => setShow((s) => ({ ...s, c: !s.c }))}
            className={inputCls}
            autoComplete="current-password"
            required
          />
        </label>
        <label className="block">
          <div className={labelCls}>New password</div>
          <PwInput
            value={next}
            onChange={setNext}
            visible={show.n}
            onToggle={() => setShow((s) => ({ ...s, n: !s.n }))}
            className={inputCls}
            autoComplete="new-password"
            minLength={12}
            maxLength={24}
            required
          />
          <div className="text-xs text-text-tertiary mt-1.5">12-24 chars, 3 of: lowercase, uppercase, digit, symbol</div>
        </label>
        <label className="block">
          <div className={labelCls}>Confirm new password</div>
          <PwInput
            value={confirm}
            onChange={setConfirm}
            visible={show.r}
            onToggle={() => setShow((s) => ({ ...s, r: !s.r }))}
            className={inputCls}
            autoComplete="new-password"
            required
          />
        </label>
        {err && <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">{err}</div>}
        <button
          type="submit"
          disabled={busy}
          className="w-full bg-text-accent hover:opacity-90 text-bg-base py-2 rounded-md font-semibold disabled:opacity-60"
        >
          {busy ? "Saving…" : "Update password"}
        </button>
      </form>
    </div>
  );
}

function PwInput({
  value,
  onChange,
  visible,
  onToggle,
  className,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  visible: boolean;
  onToggle: () => void;
  className: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "type" | "className">) {
  return (
    <div className="relative">
      <input
        {...rest}
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={className + " pr-10"}
      />
      <button
        type="button"
        onClick={onToggle}
        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
        aria-label={visible ? "hide password" : "show password"}
        tabIndex={-1}
      >
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}
