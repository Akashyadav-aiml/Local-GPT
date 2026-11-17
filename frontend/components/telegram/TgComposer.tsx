"use client";
// Telegram composer: text (Enter sends on web, newline on the Android app),
// attachments, voice notes, reply/edit bars and per-user drafts.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { FileText, Mic, Paperclip, Pencil, Send, Square, Trash2, X } from "lucide-react";
import { isNativeApp } from "@/lib/native/capacitor";
import { notify } from "@/lib/notify";
import { formatBytes } from "@/lib/telegram";
import type { TgUiMessage } from "@/lib/hooks/useTgMessages";
import { TgReplyQuote } from "./TgBubble";

const MAX_HEIGHT = 160;

// ------------------------------------------------------------ drafts

/** localStorage key prefix; one entry per portal user, keyed by peerId inside. */
const DRAFTS_KEY = "tg-drafts:v1:";

function readDrafts(userId: number): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(DRAFTS_KEY + userId);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeDraft(userId: number, peerId: string, text: string) {
  try {
    const all = readDrafts(userId);
    if (text.trim()) all[peerId] = text;
    else delete all[peerId];
    window.localStorage.setItem(DRAFTS_KEY + userId, JSON.stringify(all));
  } catch {
    // Storage full or blocked: drafts are a convenience.
  }
}

// ------------------------------------------------------------ voice

function pickVoiceMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  for (const t of ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm"]) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

type Recording = {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  startedAt: number;
  cancelled: boolean;
};

export function TgComposer({
  peerId,
  userId,
  connected,
  chatTitle,
  reply,
  onCancelReply,
  editing,
  onCancelEdit,
  onSendText,
  onSendMedia,
  onSaveEdit,
}: {
  peerId: string;
  userId: number | null;
  connected: boolean;
  chatTitle: string;
  reply: TgUiMessage | null;
  onCancelReply: () => void;
  editing: TgUiMessage | null;
  onCancelEdit: () => void;
  onSendText: (text: string, replyTo?: string) => void;
  onSendMedia: (file: File, opts: { caption?: string; replyTo?: string; voice?: boolean }) => void;
  onSaveEdit: (msgId: string, text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [rec, setRec] = useState<Recording | null>(null);
  const [, tick] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  // The draft while an edit borrows the box; restored when the edit ends.
  const stashRef = useRef<string | null>(null);
  const saveTimer = useRef<number | null>(null);

  const draftText = () => (stashRef.current !== null ? stashRef.current : textRef.current);

  // Load this chat's draft; flush it when the chat changes or closes.
  useEffect(() => {
    if (userId == null) return;
    setText(readDrafts(userId)[peerId] ?? "");
    setFiles([]);
    stashRef.current = null;
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      writeDraft(userId, peerId, draftText());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerId, userId]);

  const scheduleSave = useCallback(() => {
    if (userId == null) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => writeDraft(userId, peerId, draftText()), 400);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerId, userId]);

  // Edit mode borrows the box: stash the draft, prefill the message text.
  const editingId = editing?.msgId ?? null;
  useEffect(() => {
    if (editingId) {
      if (stashRef.current === null) stashRef.current = textRef.current;
      setText(editing?.text ?? "");
      requestAnimationFrame(() => {
        const ta = taRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      });
    } else if (stashRef.current !== null) {
      setText(stashRef.current);
      stashRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId]);

  useEffect(() => {
    if (reply) taRef.current?.focus();
  }, [reply]);

  // Autosize.
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(MAX_HEIGHT, ta.scrollHeight)}px`;
    ta.style.overflowY = ta.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [text]);

  // Stop the microphone if the chat closes mid-recording.
  const recRef = useRef(rec);
  recRef.current = rec;
  useEffect(
    () => () => {
      const r = recRef.current;
      if (!r) return;
      r.cancelled = true;
      if (r.recorder.state !== "inactive") r.recorder.stop();
      r.stream.getTracks().forEach((t) => t.stop());
    },
    [],
  );
  useEffect(() => {
    if (!rec) return;
    const id = window.setInterval(() => tick((n) => n + 1), 500);
    return () => window.clearInterval(id);
  }, [rec]);

  async function submit() {
    if (!connected) return;
    if (editing) {
      const next = text.trim();
      if (!next || next === editing.text.trim()) {
        onCancelEdit();
        return;
      }
      setSaving(true);
      const ok = await onSaveEdit(editing.msgId, next);
      setSaving(false);
      if (ok) onCancelEdit();
      return;
    }
    const body = text.trim();
    const replyTo = reply?.msgId;
    if (files.length > 0) {
      files.forEach((f, i) => onSendMedia(f, { caption: i === 0 && body ? body : undefined, replyTo }));
    } else if (body) {
      onSendText(body, replyTo);
    } else {
      return;
    }
    setText("");
    setFiles([]);
    onCancelReply();
    if (userId != null) {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      writeDraft(userId, peerId, "");
    }
    taRef.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Escape") {
      if (editing) {
        e.preventDefault();
        onCancelEdit();
      } else if (reply) {
        e.preventDefault();
        onCancelReply();
      } else if (files.length > 0) {
        e.preventDefault();
        setFiles([]);
      }
      return;
    }
    // Web: Enter sends, Shift+Enter is a newline. Android app: Enter is a newline.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isNativeApp()) {
      e.preventDefault();
      submit();
    }
  }

  function addFiles(list: FileList | File[] | null) {
    if (!list) return;
    const arr = Array.from(list).filter((f) => f.size > 0);
    if (arr.length === 0) return;
    if (editing) onCancelEdit();
    setFiles((cur) => [...cur, ...arr].slice(0, 10));
  }

  async function startRecording() {
    if (!connected || rec) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      notify.error("This browser can't record voice messages.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      notify.error("Microphone access was blocked.", { description: "Allow the microphone for this site and try again." });
      return;
    }
    const mime = pickVoiceMime();
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    const r: Recording = { recorder, stream, chunks: [], startedAt: Date.now(), cancelled: false };
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) r.chunks.push(ev.data);
    };
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      setRec(null);
      if (r.cancelled || r.chunks.length === 0) return;
      const type = recorder.mimeType || mime || "audio/webm";
      const ext = type.includes("ogg") ? "ogg" : "webm";
      const file = new File(r.chunks, `voice-${Date.now()}.${ext}`, { type: type.split(";")[0] });
      onSendMedia(file, { voice: true, replyTo: reply?.msgId });
      onCancelReply();
    };
    recorder.start(250);
    setRec(r);
  }

  function stopRecording(cancel: boolean) {
    const r = rec;
    if (!r) return;
    r.cancelled = cancel;
    if (r.recorder.state !== "inactive") r.recorder.stop();
    else {
      r.stream.getTracks().forEach((t) => t.stop());
      setRec(null);
    }
  }

  const canSend = connected && (text.trim().length > 0 || files.length > 0);
  const showMic = connected && !editing && files.length === 0 && text.trim().length === 0;
  const elapsed = rec ? Math.floor((Date.now() - rec.startedAt) / 1000) : 0;

  return (
    <div className="shrink-0 bg-wa-composer border-t border-wa-divider">
      {!connected && (
        <div className="px-4 pt-2 text-[12px] text-wa-text-muted">
          Telegram isn&apos;t connected right now. You can read chats; sending is off until it reconnects.
        </div>
      )}
      {editing && (
        <div className="flex items-start gap-2 px-4 pt-2">
          <Pencil size={16} className="mt-1.5 shrink-0 text-text-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-semibold text-text-accent">Edit message</div>
            <div className="text-[12.5px] text-wa-text-muted truncate">{editing.text}</div>
          </div>
          <button
            type="button"
            onClick={onCancelEdit}
            aria-label="Cancel edit"
            className="p-1 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
          >
            <X size={16} />
          </button>
        </div>
      )}
      {reply && !editing && (
        <div className="flex items-start gap-2 px-4 pt-2">
          <div className="min-w-0 flex-1">
            <TgReplyQuote replied={reply} chatTitle={chatTitle} />
          </div>
          <button
            type="button"
            onClick={onCancelReply}
            aria-label="Cancel reply"
            className="mt-1 p-1 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
          >
            <X size={16} />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 pt-2">
          {files.map((f, i) => (
            <div
              key={`${f.name}-${i}`}
              className="flex items-center gap-2 max-w-[260px] pl-2 pr-1 py-1 rounded-md bg-wa-panel border border-wa-divider"
            >
              <FileText size={16} className="shrink-0 text-text-accent" />
              <div className="min-w-0">
                <div className="text-[12.5px] text-wa-text truncate">{f.name}</div>
                <div className="text-[11px] text-wa-text-muted">{formatBytes(f.size)}</div>
              </div>
              <button
                type="button"
                onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}
                aria-label={`Remove ${f.name}`}
                className="p-1 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {rec ? (
        <div className="flex items-center gap-3 px-3 py-2.5">
          <button
            type="button"
            onClick={() => stopRecording(true)}
            aria-label="Discard recording"
            title="Discard"
            className="w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center text-red-500 hover:bg-wa-hover"
          >
            <Trash2 size={20} />
          </button>
          <div className="flex-1 flex items-center gap-2 text-[14px] text-wa-text">
            <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" aria-hidden />
            <span className="tabular-nums">
              {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
            </span>
            <span className="text-wa-text-muted text-[12.5px]">Recording…</span>
          </div>
          <button
            type="button"
            onClick={() => stopRecording(false)}
            aria-label="Send voice message"
            title="Send"
            className="w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center bg-text-accent text-bg-base hover:opacity-90"
          >
            <Square size={14} className="fill-current" />
          </button>
        </div>
      ) : (
        <div className="flex items-end gap-1.5 px-2 py-2">
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={!connected || !!editing}
            aria-label="Attach a file"
            title="Attach"
            className="w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center text-wa-text-muted hover:bg-wa-hover hover:text-wa-text disabled:opacity-40"
          >
            <Paperclip size={20} />
          </button>
          <textarea
            ref={taRef}
            rows={1}
            value={text}
            disabled={!connected}
            onChange={(e) => {
              setText(e.target.value);
              if (!editing) scheduleSave();
            }}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              if (editing) return;
              const pasted = e.clipboardData?.files;
              if (pasted && pasted.length > 0) {
                e.preventDefault();
                addFiles(pasted);
              }
            }}
            placeholder={
              !connected ? "Telegram isn't connected" : files.length > 0 ? "Add a caption" : "Type a message"
            }
            aria-label="Message"
            className={clsx(
              "flex-1 min-w-0 resize-none rounded-lg bg-wa-panel px-3 py-2.5 text-[14.5px] leading-[20px] text-wa-text",
              "placeholder:text-wa-text-muted outline-none disabled:opacity-60",
            )}
          />
          {showMic ? (
            <button
              type="button"
              onClick={startRecording}
              aria-label="Record a voice message"
              title="Voice message"
              className="w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
            >
              <Mic size={20} />
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={!canSend || saving}
              aria-label={editing ? "Save" : "Send"}
              title={editing ? "Save" : "Send"}
              className="w-10 h-10 shrink-0 rounded-full inline-flex items-center justify-center bg-text-accent text-bg-base hover:opacity-90 disabled:opacity-40"
            >
              {editing ? <Pencil size={17} /> : <Send size={17} />}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
