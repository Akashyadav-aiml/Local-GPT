"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { MotionConfig, motion, useMotionValue, useTransform } from "framer-motion";
import { AlertCircle, Eye, EyeOff, Loader2 } from "lucide-react";
import { login } from "@/lib/auth";
import { useAuth } from "@/components/AuthGate";
import { BrandLogo } from "@/components/ui/BrandLogo";

/**
 * The sign-in screen: a dark room with a floor lamp; pulling its cord lights
 * the room and reveals the form (username, password, Sign in). `/login` takes every
 * account; `/admin` passes `adminOnly`, which sends mode "admin" so the
 * backend refuses non-admins with the same generic error (no role
 * enumeration), and links admin password recovery.
 */
export function LoginForm({ adminOnly = false }: { adminOnly?: boolean }) {
  const router = useRouter();
  const { reload } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLInputElement>(null);

  // While the lamp is off the form is invisible, so keep it out of Tab order and the a11y tree.
  useEffect(() => {
    cardRef.current?.toggleAttribute("inert", !on);
  }, [on]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await login(username, password, adminOnly ? "admin" : undefined);
      await reload();
      router.replace("/");
    } catch (e: unknown) {
      // The backend's reason is on body.error; lib/api already turns server
      // and network failures into a short sentence there and on .message.
      const body = typeof e === "object" && e !== null && "body" in e ? e.body : undefined;
      const reason = typeof body === "object" && body !== null && "error" in body ? String(body.error) : "";
      const fallback = e instanceof Error ? e.message : "Sign-in failed. Try again.";
      setErr(
        reason === "invalid credentials"
          ? "Wrong username or password."
          : reason === "account locked, try again later"
            ? "Too many attempts. Account locked for a while."
            : reason
              ? reason.charAt(0).toUpperCase() + reason.slice(1)
              : fallback,
      );
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "lamp-input w-full h-11 px-3.5 text-[15px] rounded-lg outline-none transition-[border-color,box-shadow] duration-200";

  return (
    <MotionConfig reducedMotion="user">
      <div className="lamp-scene relative flex min-h-dvh flex-col overflow-hidden">
        <motion.div
          aria-hidden
          className="lamp-room-glow pointer-events-none absolute inset-0"
          initial={false}
          animate={{ opacity: on ? 1 : 0 }}
          transition={{ duration: 0.6 }}
        />

        <p className="lamp-hint app-safe-top relative px-6 pt-6 text-[11px] font-semibold uppercase tracking-[0.25em] sm:px-10">
          {on ? "Pull the string to turn the light off" : "Pull the string to sign in"}
        </p>

        <main className="relative flex flex-1 flex-col items-center justify-center gap-14 px-6 pb-12 md:flex-row md:gap-36">
          <Lamp on={on} onToggle={() => setOn((v) => !v)} />

          <motion.div
            ref={cardRef}
            aria-hidden={!on}
            initial={false}
            animate={on ? { opacity: 1, filter: "blur(0px)", y: 0, scale: 1 } : { opacity: 0, filter: "blur(12px)", y: 12, scale: 0.97 }}
            transition={{ duration: on ? 0.55 : 0.3, delay: on ? 0.15 : 0, ease: [0.22, 1, 0.36, 1] }}
            onAnimationComplete={() => on && userRef.current?.focus()}
            className={"lamp-card w-full max-w-[360px] rounded-2xl p-7 " + (on ? "" : "pointer-events-none")}
          >
            <div className="mb-6 flex flex-col items-center gap-3 text-center">
              <BrandLogo className="h-9 w-9" alt="" />
              <div>
                <h1 className="text-xl font-semibold tracking-tight">Welcome Back</h1>
                <p className="lamp-muted mt-1 text-[13px]">{adminOnly ? "Admin sign-in" : "Sign in to 4XBO Support"}</p>
              </div>
            </div>

            <form onSubmit={submit} className="space-y-3.5" aria-label="Sign in">
              <div>
                <label htmlFor="login-username" className="sr-only">
                  Username
                </label>
                <input
                  id="login-username"
                  ref={userRef}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  className={inputCls}
                />
              </div>

              <div className="relative">
                <label htmlFor="login-password" className="sr-only">
                  Password
                </label>
                <input
                  id="login-password"
                  type={showPw ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Password"
                  autoComplete="current-password"
                  required
                  className={inputCls + " pr-11"}
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="lamp-muted absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-2 transition-colors hover:text-white"
                  aria-label={showPw ? "Hide password" : "Show password"}
                  tabIndex={-1}
                >
                  {showPw ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>

              {adminOnly && (
                <div className="flex justify-end">
                  <Link href="/forgot-password" className="lamp-link text-[12px] font-medium transition-colors">
                    Forgot password?
                  </Link>
                </div>
              )}

              {err && (
                <p role="alert" className="lamp-error flex items-start gap-2 text-sm">
                  <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
                  {err}
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="lamp-btn !mt-5 flex h-11 w-full items-center justify-center gap-2 rounded-lg text-[13px] font-bold uppercase tracking-[0.12em] transition-[filter,opacity] duration-200 disabled:opacity-60"
              >
                {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </form>
          </motion.div>
        </main>
      </div>
    </MotionConfig>
  );
}

const PULL_TO_TOGGLE_PX = 24;

/**
 * Floor lamp with a pull cord. Drag the knob down (or click it, or press
 * Enter/Space on it) to switch the light; the cord stretches as you pull.
 */
function Lamp({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  const pull = useMotionValue(0);
  const cordHeight = useTransform(pull, (v) => 64 + v);
  const dragEndedAt = useRef(0);

  return (
    <div className="relative h-[300px] w-[240px] shrink-0 md:h-[380px] md:w-[300px]">
      {/* Light: cone, floor pool, bulb. */}
      <motion.div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        initial={false}
        animate={{ opacity: on ? 1 : 0 }}
        transition={{ duration: on ? 0.35 : 0.25, ease: "easeOut" }}
      >
        <div className="lamp-cone absolute left-1/2 top-[18px] h-[calc(100%-30px)] w-[170%] -translate-x-1/2" />
        <div className="lamp-floor absolute bottom-[-8px] left-1/2 h-10 w-[150%] -translate-x-1/2" />
        <div className="lamp-bulb absolute left-1/2 top-[10px] h-[6px] w-[64px] -translate-x-1/2 rounded-b-full" />
      </motion.div>

      {/* Body: shade, pole, base. */}
      <div aria-hidden className="lamp-metal absolute left-1/2 top-0 h-[10px] w-[124px] -translate-x-1/2 rounded-full" />
      <div aria-hidden className="lamp-metal absolute bottom-[10px] left-1/2 top-[8px] w-[5px] -translate-x-1/2" />
      <div aria-hidden className="lamp-metal absolute bottom-0 left-1/2 h-[10px] w-[96px] -translate-x-1/2 rounded-full" />

      {/* Pull cord, hanging from the shade's right side. */}
      <div className="absolute left-[calc(50%+18px)] top-[8px] flex flex-col items-center">
        <motion.div aria-hidden className="lamp-cord w-px" style={{ height: cordHeight }} />
        <motion.button
          type="button"
          aria-label={on ? "Turn the lamp off and hide the sign-in form" : "Turn the lamp on to sign in"}
          aria-pressed={on}
          className="-mt-1 flex h-11 w-11 cursor-grab touch-none items-start justify-center pt-1 active:cursor-grabbing"
          style={{ y: pull }}
          drag="y"
          dragConstraints={{ top: 0, bottom: 48 }}
          dragElastic={0.15}
          dragSnapToOrigin
          dragTransition={{ bounceStiffness: 500, bounceDamping: 15 }}
          onDragEnd={(_, info) => {
            dragEndedAt.current = Date.now();
            if (info.offset.y > PULL_TO_TOGGLE_PX) onToggle();
          }}
          onClick={() => {
            // A drag can end in a click on the same element; the drag already decided.
            if (Date.now() - dragEndedAt.current < 300) return;
            onToggle();
          }}
        >
          <span className="lamp-knob block h-[18px] w-[9px] rounded-full" />
        </motion.button>
      </div>
    </div>
  );
}
