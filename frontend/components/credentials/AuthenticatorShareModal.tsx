"use client";

/**
 * Share account: one Authenticator entry's setup key as a QR code and as
 * text, so an employee can add the account to Google Authenticator, Microsoft
 * Authenticator or any other app on their phone, which then makes the same
 * codes as this page.
 *
 * The key is fetched when the dialog opens (each open is one `otp_share` row
 * in Activity, also under React Strict Mode's double effects) and dropped when
 * it closes; nothing caches it. On a phone, "Open in authenticator app" hands
 * the otpauth:// link to whichever app handles it, since a phone can't scan
 * its own screen.
 */

import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { Modal, primaryButton, secondaryButton } from "./Modal";
import { notify } from "@/lib/notify";
import {
  COPIED_LABEL,
  apiErrorCode,
  apiErrorStatus,
  copySecret,
  shareAuthenticator,
  type AuthenticatorEntry,
  type AuthenticatorShare,
} from "@/lib/credentials";

type State =
  | { kind: "loading" }
  | { kind: "ready"; share: AuthenticatorShare }
  | { kind: "error"; message: string };

/** What every app assumes when a key comes without settings. */
const isDefaultKey = (s: AuthenticatorShare) => s.algorithm === "SHA1" && s.digits === 6 && s.period === 30;

function shareError(e: unknown): string {
  if (apiErrorStatus(e) === 429) return "Too many shares in a row. Wait a minute, then try again.";
  if (apiErrorStatus(e) === 404) return "This account no longer exists.";
  if (apiErrorCode(e) === "otp_key_unreadable" && e instanceof Error) return e.message;
  return e instanceof Error ? e.message : "Couldn’t load the QR code";
}

export function AuthenticatorShareModal({
  entry,
  onClose,
}: {
  /** The account to share; null = closed. */
  entry: AuthenticatorEntry | null;
  onClose: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  const [onPhone, setOnPhone] = useState(false);

  // Reset while rendering when the dialog opens, closes or switches account
  // (not in an effect), so no frame ever shows another account's QR code,
  // and closing drops the key from state.
  const id = entry?.id ?? null;
  const [shownId, setShownId] = useState<number | null>(null);
  if (id !== shownId) {
    setShownId(id);
    setState({ kind: "loading" });
    setCopied(false);
    setAttempt(0);
  }

  // One request per open (and per Try again). Strict Mode runs effects twice
  // in development; `asked` keeps that from writing a second audit row, and
  // `wanted` drops a reply that arrives after the dialog closed or moved on.
  const want = id === null ? null : `${id}:${attempt}`;
  const asked = useRef<string | null>(null);
  const wanted = useRef<string | null>(null);
  useEffect(() => {
    wanted.current = want;
    if (want === null || id === null) {
      asked.current = null;
      return;
    }
    if (asked.current === want) return;
    asked.current = want;
    shareAuthenticator(id).then(
      (share) => {
        if (wanted.current === want) setState({ kind: "ready", share });
      },
      (e) => {
        if (wanted.current === want) setState({ kind: "error", message: shareError(e) });
      },
    );
  }, [want, id]);

  useEffect(() => {
    setOnPhone(window.matchMedia("(pointer: coarse)").matches);
  }, []);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);

  async function copyKey(secret: string) {
    if (await copySecret(secret)) {
      setCopied(true);
      notify.success(COPIED_LABEL);
    } else {
      notify.error("Couldn’t copy. Click the dialog and retry.");
    }
  }

  const share = state.kind === "ready" ? state.share : null;
  const who = entry ? [entry.name, entry.account].filter(Boolean).join(" · ") : "";

  return (
    <Modal
      open={!!entry}
      title="Share account"
      onClose={onClose}
      footer={
        <button type="button" onClick={onClose} className={primaryButton}>
          Done
        </button>
      }
    >
      <p className="text-sm text-text-secondary truncate" title={who}>
        {who}
      </p>

      <div className="mt-4 flex flex-col items-center gap-4">
        {share ? (
          // A framed white tile, as on the vault setup screen: the QR keeps its
          // quiet zone and a clear edge on both themes.
          <div className="rounded-2xl border border-border-subtle bg-bg-elevated p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={share.qr}
              alt={`QR code to add ${share.name} to an authenticator app`}
              width={220}
              height={220}
              className="block rounded-lg bg-white p-2"
            />
          </div>
        ) : state.kind === "error" ? (
          <div className="flex min-h-[160px] w-full flex-col items-center justify-center gap-3 text-center">
            <p role="alert" className="text-sm text-status-offline">
              {state.message}
            </p>
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className={secondaryButton}>
              <RefreshCw size={14} aria-hidden /> Try again
            </button>
          </div>
        ) : (
          // Same footprint as the QR tile, so nothing jumps when it arrives.
          <div className="flex h-[262px] w-[262px] items-center justify-center rounded-2xl border border-border-subtle bg-bg-elevated">
            <Loader2 size={22} className="animate-spin text-text-tertiary" aria-label="Loading QR code" />
          </div>
        )}

        {share && (
          <>
            <ol className="w-full list-decimal space-y-1 pl-5 text-sm text-text-secondary">
              <li>Open Google Authenticator, Microsoft Authenticator or another authenticator app on the phone.</li>
              <li>
                Tap <span className="font-semibold text-text-primary">+</span>, then{" "}
                <span className="font-semibold text-text-primary">Scan a QR code</span>, and point the camera here.
              </li>
            </ol>

            {onPhone && (
              <a href={share.uri} className={`${secondaryButton} w-full`}>
                <ExternalLink size={14} aria-hidden /> Open in authenticator app
              </a>
            )}

            <div className="w-full">
              <p className="mb-1.5 text-[13px] font-medium text-text-secondary">Or enter this setup key</p>
              <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-bg-base px-3 py-2">
                {/* Wraps between groups of four, so a group is never split across lines. */}
                <code className="flex-1 break-words font-mono text-[13px] tracking-wider text-text-primary">
                  {share.secret.match(/.{1,4}/g)?.join(" ")}
                </code>
                <button
                  type="button"
                  onClick={() => void copyKey(share.secret)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
                >
                  {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              {!isDefaultKey(share) && (
                // The QR code carries these; typed keys need them set by hand.
                <p className="mt-1.5 text-[13px] text-text-tertiary">
                  When typing it, also set: Time-based · {share.algorithm} · {share.digits} digits · {share.period} s
                </p>
              )}
            </div>

            <div className="flex w-full gap-2.5 rounded-lg border border-border-subtle bg-bg-base p-3 text-[13px] leading-5 text-text-tertiary">
              <ShieldAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-status-offline" />
              <p>
                Anyone with this QR code or key can make this account’s codes on their own phone until its two-step
                login is reset on the website. Share it only with the person who needs it. Activity records this share.
              </p>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
