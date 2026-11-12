"use client";

/**
 * Authenticator dialogs.
 *
 * Add account has three tabs, like a browser authenticator extension:
 *   QR code  "Paste QR screenshot" reads an image (or otpauth link) from the
 *            clipboard: take it with Win+Shift+S. A web page can't look at
 *            another tab without the browser's share picker, so there is no
 *            "select on page". "Upload QR image" reads a file; Ctrl+V works too.
 *            Adds right away.
 *   Manual   Issuer, Account, Secret, Type, Algorithm, Digits, Period → Save.
 *   Paste    otpauth:// links (one per line) or a Google Authenticator export
 *            link → Import.
 * QR images are decoded in this browser with jsqr; nothing but the parsed
 * key is sent. A Google Authenticator "Transfer accounts" QR adds every
 * account in it.
 *
 * Edit account renames (Issuer, Account) and can replace the secret; the
 * saved secret is never shown.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import jsQR from "jsqr";
import { ClipboardPaste, ImageUp, KeyRound, Loader2, ScanLine, Upload } from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import {
  AUTHENTICATOR_ALGORITHMS,
  AUTHENTICATOR_LIMITS,
  createAuthenticator,
  linkToCreate,
  normalizeTotpSecret,
  parseAuthenticatorImport,
  type AuthenticatorAlgorithm,
  type AuthenticatorCreate,
  type AuthenticatorEntry,
  type AuthenticatorImport,
  type AuthenticatorPatch,
  type AuthenticatorSection,
} from "@/lib/credentials";
import { Modal, ghostButton, primaryButton, textInput } from "./Modal";

type Tab = "qr" | "manual" | "paste";

const TABS: { id: Tab; label: string; icon: typeof ScanLine }[] = [
  { id: "qr", label: "QR code", icon: ScanLine },
  { id: "manual", label: "Manual", icon: KeyRound },
  { id: "paste", label: "Paste", icon: ClipboardPaste },
];

const ALGORITHM_LABEL: Record<AuthenticatorAlgorithm, string> = { SHA1: "SHA-1", SHA256: "SHA-256", SHA512: "SHA-512" };

const fieldLabel = "block text-sm font-medium text-text-primary mb-1.5";
const wideButton =
  "w-full inline-flex items-center justify-center gap-2 h-11 rounded-lg text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed";
const accentWide = clsx(wideButton, "bg-text-accent text-bg-base hover:opacity-90");
const mutedWide = clsx(wideButton, "bg-bg-elevated text-text-secondary hover:text-text-primary");

/** Reads the first QR code in a picture. Big pictures are shrunk first; small ones are read as they are. */
function decodeQr(source: CanvasImageSource, width: number, height: number): string | null {
  for (const side of [2400, 1200]) {
    const scale = Math.min(1, side / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    g.drawImage(source, 0, 0, w, h);
    const found = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "attemptBoth" });
    if (found?.data) return found.data;
    if (scale === 1) break;
  }
  return null;
}

async function decodeQrFile(file: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  try {
    return decodeQr(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/** Adds every account in order; returns how many were added and which failed. */
async function addAll(items: AuthenticatorCreate[]): Promise<{ added: number; failed: string[] }> {
  let added = 0;
  const failed: string[] = [];
  for (const item of items) {
    try {
      await createAuthenticator(item);
      added += 1;
    } catch (e) {
      failed.push(`${item.name}${e instanceof Error ? ` (${e.message})` : ""}`);
    }
  }
  return { added, failed };
}

export type AddResult = { added: number; failed: string[]; skipped: string[] };

export function AuthenticatorAddModal({
  open,
  sectionId,
  onClose,
  onAdded,
}: {
  open: boolean;
  /** New accounts go into this section (null = "No section"). */
  sectionId: number | null;
  onClose: () => void;
  /** After at least one account was added (the dialog has closed). */
  onAdded: (result: AddResult) => void;
}) {
  const [tab, setTab] = useState<Tab>("qr");
  const [busy, setBusy] = useState<null | "clipboard" | "upload" | "save" | "import">(null);
  const [error, setError] = useState<string | null>(null);
  const [issuer, setIssuer] = useState("");
  const [account, setAccount] = useState("");
  const [secret, setSecret] = useState("");
  const [algorithm, setAlgorithm] = useState<AuthenticatorAlgorithm>("SHA1");
  const [digits, setDigits] = useState(6);
  const [period, setPeriod] = useState(30);
  const [pasted, setPasted] = useState("");
  const [clipboardOk, setClipboardOk] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const asking = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Reset while rendering the newly opened dialog (not in an effect), so it
  // never shows the last dialog's text for a frame.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setTab("qr");
      setBusy(null);
      setError(null);
      setIssuer("");
      setAccount("");
      setSecret("");
      setAlgorithm("SHA1");
      setDigits(6);
      setPeriod(30);
      setPasted("");
      // Missing in the Android app's WebView (and Firefox); there Ctrl+V / Upload remain.
      setClipboardOk(typeof navigator.clipboard?.read === "function");
    }
  }

  /** Adds what a QR or the Paste box held, then closes. */
  const importText = useCallback(
    async (text: string, from: "clipboard" | "upload" | "import") => {
      setError(null);
      let parsed: AuthenticatorImport;
      try {
        parsed = parseAuthenticatorImport(text);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Not an authenticator QR code or link.");
        return;
      }
      setBusy(from);
      const { added, failed } = await addAll(parsed.links.map((l) => ({ ...linkToCreate(l), sectionId })));
      setBusy(null);
      if (added === 0) {
        setError(`Couldn’t add ${failed.join("; ")}`);
        return;
      }
      onClose();
      onAdded({ added, failed, skipped: parsed.skipped });
    },
    [onAdded, onClose, sectionId],
  );

  const readFile = useCallback(
    async (file: Blob, from: "clipboard" | "upload" = "upload") => {
      setError(null);
      setBusy(from);
      let text: string | null = null;
      try {
        text = await decodeQrFile(file);
      } catch {
        setBusy(null);
        setError("Couldn’t read that image.");
        return;
      }
      setBusy(null);
      if (!text) {
        setError("No QR code found in that image. Try a sharper or closer screenshot.");
        return;
      }
      await importText(text, from);
    },
    [importText],
  );

  /** The button twin of Ctrl+V: the browser asks once to allow reading the clipboard. */
  async function pasteFromClipboard() {
    setError(null);
    let items: ClipboardItems;
    try {
      items = await navigator.clipboard.read();
    } catch {
      setError("The browser didn’t allow reading the clipboard. Press Ctrl+V here instead.");
      return;
    }
    for (const item of items) {
      const image = item.types.find((t) => t.startsWith("image/"));
      if (image) {
        await readFile(await item.getType(image), "clipboard");
        return;
      }
      if (item.types.includes("text/plain")) {
        const text = await (await item.getType("text/plain")).text();
        if (/^\s*otpauth(-migration)?:/i.test(text)) {
          await importText(text, "clipboard");
          return;
        }
      }
    }
    setError("No QR screenshot on the clipboard. Press Win+Shift+S, select the QR code, then try again.");
  }

  // Ctrl+V a screenshot while the QR code tab is open.
  useEffect(() => {
    if (!open || tab !== "qr") return;
    const onPaste = (e: ClipboardEvent) => {
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/"));
      if (file) {
        e.preventDefault();
        void readFile(file);
        return;
      }
      const text = e.clipboardData?.getData("text") ?? "";
      if (/^\s*otpauth(-migration)?:/i.test(text)) {
        e.preventDefault();
        void importText(text, "import");
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [open, tab, readFile, importText]);

  const dirty = !!(issuer.trim() || account.trim() || secret.trim() || pasted.trim());

  const requestClose = useCallback(async () => {
    if (busy || asking.current) return;
    if (dirty) {
      asking.current = true;
      const discard = await confirm({
        title: "Discard this account?",
        body: "What you entered will be lost.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
      });
      asking.current = false;
      if (!discard) return;
    }
    onClose();
  }, [busy, dirty, confirm, onClose]);

  const closeHandler = useCallback(() => void requestClose(), [requestClose]);

  async function saveManual(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const key = normalizeTotpSecret(secret);
    if (!issuer.trim() && !account.trim()) {
      setError("Enter an issuer or an account.");
      return;
    }
    if (!key) {
      setError(
        secret.trim()
          ? `The secret uses letters A–Z and digits 2–7, at least ${AUTHENTICATOR_LIMITS.secretMinChars} characters.`
          : "Enter the secret (the setup key the website shows).",
      );
      return;
    }
    setError(null);
    setBusy("save");
    try {
      await createAuthenticator({
        name: (issuer.trim() || account.trim()).slice(0, AUTHENTICATOR_LIMITS.name),
        account: issuer.trim() ? account.trim() : "",
        issuer: issuer.trim(),
        secret: key,
        algorithm,
        digits,
        period,
        sectionId,
      });
    } catch (err) {
      setBusy(null);
      setError(err instanceof Error ? err.message : "Save failed");
      return;
    }
    setBusy(null);
    onClose();
    onAdded({ added: 1, failed: [], skipped: [] });
  }

  const manualFormId = "authenticator-manual";
  const footer =
    tab === "manual" ? (
      <>
        <button type="button" onClick={closeHandler} className={ghostButton} disabled={!!busy}>
          Cancel
        </button>
        <button type="submit" form={manualFormId} className={primaryButton} disabled={!!busy}>
          {busy === "save" && <Loader2 size={15} className="animate-spin" aria-hidden />}
          Save
        </button>
      </>
    ) : null;

  return (
    <>
      <Modal open={open} title="Add account" onClose={closeHandler} footer={footer}>
        <div className="space-y-4">
          <div role="tablist" aria-label="How to add" className="grid grid-cols-3 gap-1 rounded-lg bg-bg-elevated p-1">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                disabled={!!busy}
                onClick={() => {
                  setTab(id);
                  setError(null);
                }}
                className={clsx(
                  "inline-flex items-center justify-center gap-1.5 h-9 rounded-md text-sm font-medium transition-colors",
                  tab === id ? "bg-text-accent text-bg-base" : "text-text-secondary hover:text-text-primary",
                )}
              >
                <Icon size={15} aria-hidden /> {label}
              </button>
            ))}
          </div>

          {tab === "qr" && (
            <div className="space-y-3">
              <p className="text-sm text-text-tertiary">
                Take a screenshot of the website’s QR code with{" "}
                <span className="font-medium text-text-secondary">Win + Shift + S</span>, then paste it here.
              </p>
              {clipboardOk && (
                <button type="button" onClick={() => void pasteFromClipboard()} disabled={!!busy} className={accentWide}>
                  {busy === "clipboard" ? (
                    <Loader2 size={16} className="animate-spin" aria-hidden />
                  ) : (
                    <ClipboardPaste size={16} aria-hidden />
                  )}
                  Paste QR screenshot
                </button>
              )}
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                disabled={!!busy}
                className={clipboardOk ? mutedWide : accentWide}
              >
                {busy === "upload" ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <ImageUp size={16} aria-hidden />}
                Upload QR image
              </button>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void readFile(file);
                }}
              />
              <p className="text-[12px] text-text-tertiary">Or press Ctrl+V anywhere in this window.</p>
            </div>
          )}

          {tab === "manual" && (
            <form id={manualFormId} onSubmit={saveManual} noValidate className="space-y-4">
              <div>
                <label htmlFor="otp-issuer" className={fieldLabel}>
                  Issuer
                </label>
                <input
                  id="otp-issuer"
                  autoFocus
                  value={issuer}
                  maxLength={AUTHENTICATOR_LIMITS.name}
                  onChange={(e) => setIssuer(e.target.value)}
                  placeholder="Google, GitHub…"
                  className={textInput}
                />
              </div>
              <div>
                <label htmlFor="otp-account" className={fieldLabel}>
                  Account
                </label>
                <input
                  id="otp-account"
                  value={account}
                  maxLength={AUTHENTICATOR_LIMITS.account}
                  onChange={(e) => setAccount(e.target.value)}
                  className={textInput}
                />
              </div>
              <div>
                <label htmlFor="otp-secret" className={fieldLabel}>
                  Secret
                </label>
                <textarea
                  id="otp-secret"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  rows={3}
                  autoComplete="off"
                  spellCheck={false}
                  className={clsx(textInput, "font-mono resize-y")}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-sm font-medium text-text-primary">
                  Type
                  <select value="totp" disabled className={clsx(textInput, "mt-1.5")}>
                    <option value="totp">Time-based</option>
                  </select>
                </label>
                <label className="text-sm font-medium text-text-primary">
                  Algorithm
                  <select
                    value={algorithm}
                    onChange={(e) => setAlgorithm(e.target.value as AuthenticatorAlgorithm)}
                    className={clsx(textInput, "mt-1.5")}
                  >
                    {AUTHENTICATOR_ALGORITHMS.map((a) => (
                      <option key={a} value={a}>
                        {ALGORITHM_LABEL[a]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm font-medium text-text-primary">
                  Digits
                  <input
                    type="number"
                    min={6}
                    max={8}
                    value={digits}
                    onChange={(e) => setDigits(Math.min(8, Math.max(6, Number(e.target.value) || 6)))}
                    className={clsx(textInput, "mt-1.5")}
                  />
                </label>
                <label className="text-sm font-medium text-text-primary">
                  Period
                  <input
                    type="number"
                    min={10}
                    max={120}
                    value={period}
                    onChange={(e) => setPeriod(Math.min(120, Math.max(10, Number(e.target.value) || 30)))}
                    className={clsx(textInput, "mt-1.5")}
                  />
                </label>
              </div>
            </form>
          )}

          {tab === "paste" && (
            <div className="space-y-3">
              <p className="text-sm text-text-tertiary">
                Paste an otpauth link, transfer text, or another supported authenticator export.
              </p>
              <textarea
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                rows={5}
                autoFocus
                spellCheck={false}
                placeholder="otpauth://totp/…"
                aria-label="Authenticator link or export"
                className={clsx(textInput, "font-mono text-[13px] resize-y")}
              />
              <button
                type="button"
                onClick={() => void importText(pasted, "import")}
                disabled={!pasted.trim() || !!busy}
                className={pasted.trim() ? accentWide : mutedWide}
              >
                {busy === "import" ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <Upload size={16} aria-hidden />}
                Import
              </button>
            </div>
          )}

          {error && <p className="text-[13px] text-status-offline break-words">{error}</p>}
          <p className="text-[12px] text-text-tertiary">
            Everyone who can unlock the vault sees this account’s codes. The secret is stored encrypted and never shown
            again.
          </p>
        </div>
      </Modal>
      {confirmDialog}
    </>
  );
}

export function AuthenticatorEditModal({
  entry,
  sections,
  onClose,
  onSave,
}: {
  entry: AuthenticatorEntry | null;
  sections: AuthenticatorSection[];
  onClose: () => void;
  onSave: (patch: AuthenticatorPatch) => Promise<void>;
}) {
  const [issuer, setIssuer] = useState("");
  const [account, setAccount] = useState("");
  const [secret, setSecret] = useState("");
  const [sectionId, setSectionId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Prefilled while rendering, so the dialog never shows the previous entry for a frame.
  const [shownEntry, setShownEntry] = useState<AuthenticatorEntry | null>(null);
  if (entry !== shownEntry) {
    setShownEntry(entry);
    if (entry) {
      setIssuer(entry.name);
      setAccount(entry.account);
      setSectionId(entry.sectionId);
      setSecret("");
      setError(null);
      setSaving(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!entry || saving) return;
    if (!issuer.trim()) {
      setError("Enter an issuer.");
      return;
    }
    const key = secret.trim() ? normalizeTotpSecret(secret) : null;
    if (secret.trim() && !key) {
      setError(`The secret uses letters A–Z and digits 2–7, at least ${AUTHENTICATOR_LIMITS.secretMinChars} characters.`);
      return;
    }
    const patch: AuthenticatorPatch = {
      ...(issuer.trim() !== entry.name ? { name: issuer.trim() } : {}),
      ...(account.trim() !== entry.account ? { account: account.trim() } : {}),
      ...(sectionId !== entry.sectionId ? { sectionId } : {}),
      ...(key ? { secret: key, algorithm: entry.algorithm, digits: entry.digits, period: entry.period } : {}),
    };
    setSaving(true);
    try {
      if (Object.keys(patch).length > 0) await onSave(patch);
      else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setSaving(false);
    }
  }

  const formId = "authenticator-edit";
  return (
    <Modal
      open={!!entry}
      title="Edit account"
      onClose={() => !saving && onClose()}
      footer={
        <>
          <button type="button" onClick={onClose} className={ghostButton} disabled={saving}>
            Cancel
          </button>
          <button type="submit" form={formId} className={primaryButton} disabled={saving}>
            {saving && <Loader2 size={15} className="animate-spin" aria-hidden />}
            Save
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <div>
          <label htmlFor="otp-edit-issuer" className={fieldLabel}>
            Issuer
          </label>
          <input
            id="otp-edit-issuer"
            autoFocus
            value={issuer}
            maxLength={AUTHENTICATOR_LIMITS.name}
            onChange={(e) => setIssuer(e.target.value)}
            className={textInput}
          />
        </div>
        <div>
          <label htmlFor="otp-edit-account" className={fieldLabel}>
            Account
          </label>
          <input
            id="otp-edit-account"
            value={account}
            maxLength={AUTHENTICATOR_LIMITS.account}
            onChange={(e) => setAccount(e.target.value)}
            className={textInput}
          />
        </div>
        <div>
          <label htmlFor="otp-edit-section" className={fieldLabel}>
            Section
          </label>
          <select
            id="otp-edit-section"
            value={sectionId ?? ""}
            onChange={(e) => setSectionId(e.target.value ? Number(e.target.value) : null)}
            className={textInput}
          >
            <option value="">No section</option>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="otp-edit-secret" className={fieldLabel}>
            New secret <span className="font-normal text-text-tertiary">(only if the website gave you a new one)</span>
          </label>
          <textarea
            id="otp-edit-secret"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            rows={2}
            autoComplete="off"
            spellCheck={false}
            placeholder="Leave empty to keep the current one"
            className={clsx(textInput, "font-mono resize-y")}
          />
        </div>
        {error && <p className="text-[13px] text-status-offline break-words">{error}</p>}
      </form>
    </Modal>
  );
}
