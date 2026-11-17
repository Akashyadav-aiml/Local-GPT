"use client";
// One Telegram message bubble: entities (bold/italic/links/…) by UTF-16
// offset, reply quote, media, edited/deleted marks, time and ticks.
// Its own component: WhatsApp's bubble in ChatPanel.tsx stays untouched.

import { useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  AlertCircle,
  Ban,
  BarChart3,
  Check,
  CheckCheck,
  Clock,
  CornerUpRight,
  Download,
  FileText,
  MapPin,
  RefreshCw,
  Sticker,
  User,
  X,
} from "lucide-react";
import {
  formatBytes,
  tgBubbleTime,
  tgMediaUrl,
  tgTypeLabel,
  type TgEntity,
  type TgMessage,
} from "@/lib/telegram";
import type { TgUiMessage } from "@/lib/hooks/useTgMessages";

export type TgViewerImage = { src: string; name: string; downloadHref: string | null };

// ------------------------------------------------------------ entities

type Span = { e: TgEntity; idx: number; start: number; end: number };
type Ctx = { inLink: boolean; inCode: boolean; revealed: Set<number>; reveal: (idx: number) => void };

const SAFE_SCHEME = /^(https?:|tg:|mailto:|tel:)/i;

/** A clickable href, or null for anything that isn't a plain web/Telegram/mail/phone link. */
function safeHref(raw: string | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (SAFE_SCHEME.test(v)) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null; // javascript:, data:, …
  if (/^[\w-]+(\.[\w-]+)+/.test(v)) return `https://${v}`;
  return null;
}

const URL_RE = /((?:https?:\/\/|www\.)[^\s<]+|\bt\.me\/[^\s<]+)/gi;

/** Plain URLs in text no entity covers. */
function linkify(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    const trail = /[.,!?:;)\]}'"]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    const at = m.index ?? 0;
    const href = safeHref(url);
    if (!href || !url) continue;
    if (at > last) out.push(text.slice(last, at));
    out.push(
      <a
        key={`${key}-u${n++}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-wa-link hover:underline"
        onClick={(e) => e.stopPropagation()}
      >
        {url}
      </a>,
    );
    last = at + url.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function byStart(a: Span, b: Span): number {
  return a.start - b.start || b.end - a.end;
}

/**
 * Nest entity spans inside [start, end). Overlapping spans that run past the
 * end of an earlier sibling are split: the part inside goes in, the rest is
 * queued again, so every character keeps every entity that covers it.
 */
function build(text: string, spans: Span[], start: number, end: number, ctx: Ctx, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const queue = spans.slice().sort(byStart);
  let cursor = start;
  let n = 0;
  const plain = (s: string, k: string) => {
    if (!s) return;
    if (ctx.inLink || ctx.inCode) out.push(s);
    else out.push(...linkify(s, k));
  };
  while (queue.length > 0) {
    const top = queue.shift()!;
    if (top.end <= cursor) continue;
    const s = Math.max(top.start, cursor);
    plain(text.slice(cursor, s), `${key}-p${n}`);
    const children: Span[] = [];
    for (let i = 0; i < queue.length; ) {
      const c = queue[i];
      if (c.start >= top.end) {
        i++;
        continue;
      }
      queue.splice(i, 1);
      children.push({ ...c, start: Math.max(c.start, s), end: Math.min(c.end, top.end) });
      if (c.end > top.end) queue.push({ ...c, start: top.end });
    }
    queue.sort(byStart);
    const k = `${key}-e${n++}`;
    out.push(wrap(text, { ...top, start: s }, children, ctx, k));
    cursor = top.end;
  }
  plain(text.slice(cursor, end), `${key}-tail`);
  return out;
}

function wrap(text: string, span: Span, children: Span[], ctx: Ctx, key: string): ReactNode {
  const { e } = span;
  const segment = text.slice(span.start, span.end);
  const inner = (next: Partial<Ctx> = {}) => build(text, children, span.start, span.end, { ...ctx, ...next }, key);
  const link = (href: string | null) =>
    href && !ctx.inLink ? (
      <a
        key={key}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-wa-link hover:underline"
        onClick={(ev) => ev.stopPropagation()}
      >
        {inner({ inLink: true })}
      </a>
    ) : (
      <span key={key} className="text-wa-link">
        {inner({ inLink: true })}
      </span>
    );

  switch (e.type) {
    case "bold":
      return (
        <strong key={key} className="font-semibold">
          {inner()}
        </strong>
      );
    case "italic":
      return <em key={key}>{inner()}</em>;
    case "underline":
      return (
        <span key={key} className="underline">
          {inner()}
        </span>
      );
    case "strike":
      return (
        <span key={key} className="line-through">
          {inner()}
        </span>
      );
    case "code":
      return (
        <code key={key} className="font-mono text-[0.92em] px-1 rounded bg-bg-base/30">
          {inner({ inCode: true })}
        </code>
      );
    case "pre":
      return (
        <pre
          key={key}
          className="block my-1 p-2 rounded font-mono text-[0.9em] whitespace-pre-wrap [overflow-wrap:anywhere] bg-bg-base/30"
        >
          {inner({ inCode: true })}
        </pre>
      );
    case "url":
      return link(safeHref(segment));
    case "text_url":
      return link(safeHref(e.url));
    case "mention":
      return link(segment.startsWith("@") && segment.length > 1 ? `https://t.me/${segment.slice(1)}` : null);
    case "email":
      return link(`mailto:${segment}`);
    case "phone":
      return link(`tel:${segment.replace(/[^\d+]/g, "")}`);
    case "mention_name":
    case "hashtag":
      return (
        <span key={key} className={clsx("text-wa-link", e.type === "mention_name" && "font-semibold")}>
          {inner()}
        </span>
      );
    case "spoiler": {
      const shown = ctx.revealed.has(span.idx);
      return (
        <span
          key={key}
          role={shown ? undefined : "button"}
          title={shown ? undefined : "Show spoiler"}
          onClick={(ev) => {
            if (shown) return;
            ev.stopPropagation();
            ctx.reveal(span.idx);
          }}
          className={clsx(
            "rounded transition-[filter] duration-200",
            !shown && "blur-[4px] select-none cursor-pointer bg-wa-text-muted/30",
          )}
        >
          {inner()}
        </span>
      );
    }
    case "blockquote":
      return (
        <span key={key} className="block my-1 pl-2 border-l-2 border-wa-link">
          {inner()}
        </span>
      );
    default:
      return <span key={key}>{inner()}</span>;
  }
}

function EntityText({ text, entities }: { text: string; entities: TgEntity[] }) {
  const [revealed, setRevealed] = useState<Set<number>>(() => new Set());
  const spans: Span[] = [];
  entities.forEach((e, idx) => {
    if (!e || e.length <= 0 || e.offset < 0 || e.offset >= text.length) return;
    spans.push({ e, idx, start: e.offset, end: Math.min(text.length, e.offset + e.length) });
  });
  const ctx: Ctx = {
    inLink: false,
    inCode: false,
    revealed,
    reveal: (idx) => setRevealed((cur) => new Set(cur).add(idx)),
  };
  return <>{build(text, spans, 0, text.length, ctx, "t")}</>;
}

// ------------------------------------------------------------ bubble

/** Display box for a photo/video: fits 300×340, keeps the aspect ratio. */
function mediaBox(m: TgMessage, maxW = 300, maxH = 340): { width: number; height: number } | null {
  const w = m.media?.width;
  const h = m.media?.height;
  if (!w || !h) return null;
  const scale = Math.min(1, maxW / w, maxH / h);
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

function MediaBlock({ m, onOpenImage }: { m: TgUiMessage; onOpenImage: (img: TgViewerImage) => void }) {
  const isLocal = !!m.local;
  const src = m.localUrl ?? (isLocal ? "" : tgMediaUrl(m.peerId, m.msgId));
  const downloadHref = isLocal ? null : tgMediaUrl(m.peerId, m.msgId, true);
  const name = m.media?.name || tgTypeLabel(m.type).replace(/^\S+\s/, "");
  const mime = m.media?.mime || "";

  if (m.type === "photo" || (m.type === "sticker" && mime.startsWith("image/"))) {
    const sticker = m.type === "sticker";
    const box = sticker ? mediaBox(m, 160, 160) : mediaBox(m);
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (src) onOpenImage({ src, name: m.media?.name || "Photo", downloadHref });
        }}
        className={clsx("block overflow-hidden", sticker ? "rounded-md" : "rounded-md bg-bg-base/20")}
        style={box ?? undefined}
        aria-label={sticker ? "Sticker" : "Open photo"}
      >
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={sticker ? "Sticker" : "Photo"}
            loading="lazy"
            className={clsx(
              "block",
              box ? "w-full h-full object-cover" : sticker ? "max-w-[160px] max-h-[160px]" : "max-w-[300px] max-h-[340px]",
            )}
          />
        ) : null}
      </button>
    );
  }

  if (m.type === "sticker" && mime.startsWith("video/")) {
    return src ? (
      <video src={src} autoPlay muted loop playsInline className="block max-w-[160px] max-h-[160px]" />
    ) : null;
  }

  if (m.type === "sticker") {
    return (
      <div className="flex items-center gap-2 px-2 py-1.5 text-[13px] text-wa-text-muted">
        <Sticker size={16} />
        <span>Sticker</span>
      </div>
    );
  }

  if (m.type === "video" || m.type === "gif") {
    const box = mediaBox(m);
    const gif = m.type === "gif";
    return src ? (
      <video
        src={src}
        controls={!gif}
        preload={gif ? "auto" : "none"}
        autoPlay={gif}
        muted={gif}
        loop={gif}
        playsInline
        style={box ?? undefined}
        className={clsx("block rounded-md bg-bg-base/40", box ? "" : "w-[300px] max-w-full aspect-video")}
        onClick={(e) => e.stopPropagation()}
      />
    ) : null;
  }

  if (m.type === "voice" || m.type === "audio") {
    return (
      <div className="px-1 pt-1 pb-0.5 space-y-1" onClick={(e) => e.stopPropagation()}>
        {m.type === "audio" && m.media?.name && (
          <div className="text-[12.5px] font-medium text-wa-text truncate max-w-[260px]">{m.media.name}</div>
        )}
        {src ? <audio src={src} controls preload="none" className="block w-[260px] max-w-full h-10" /> : null}
      </div>
    );
  }

  if (m.type === "document") {
    return (
      <div className="flex items-center gap-3 p-2 rounded-md bg-bg-base/20 min-w-[220px] max-w-[300px]">
        <FileText size={28} className="shrink-0 text-text-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-wa-text truncate" title={name}>
            {name}
          </div>
          <div className="text-[11.5px] text-wa-text-muted">
            {[formatBytes(m.media?.size), mime.split("/")[1]?.toUpperCase()].filter(Boolean).join(" · ")}
          </div>
        </div>
        {downloadHref && (
          <a
            href={downloadHref}
            download
            onClick={(e) => e.stopPropagation()}
            aria-label={`Download ${name}`}
            title="Download"
            className="shrink-0 p-1.5 rounded-full text-wa-text-muted hover:bg-wa-hover hover:text-wa-text"
          >
            <Download size={18} />
          </a>
        )}
      </div>
    );
  }

  return null;
}

/** Location / contact / poll / other: an icon in front of the server's text. */
function InfoIcon({ type }: { type: TgMessage["type"] }) {
  const Icon = type === "location" ? MapPin : type === "contact" ? User : type === "poll" ? BarChart3 : FileText;
  return <Icon size={14} className="inline -mt-0.5 mr-1 text-wa-text-muted" />;
}

function Ticks({ m }: { m: TgUiMessage }) {
  if (m.local === "failed") return <AlertCircle size={14} className="text-red-500" aria-label="Not sent" />;
  if (m.local === "pending") return <Clock size={13} className="text-wa-text-muted" aria-label="Sending" />;
  if (m.status === "read") return <CheckCheck size={15} className="text-text-accent" aria-label="Read" />;
  return <Check size={15} className="text-wa-text-muted" aria-label="Sent" />;
}

function Meta({ m, onRetry, onDiscard }: { m: TgUiMessage; onRetry?: () => void; onDiscard?: () => void }) {
  return (
    <>
      {m.editedAt && !m.deletedAt ? <span className="italic">edited</span> : null}
      {m.deletedAt ? (
        <span className="italic inline-flex items-center gap-0.5" title="Deleted on Telegram — kept here for the team">
          <Ban size={11} className="-mt-px" />
          deleted
        </span>
      ) : null}
      {m.local === "failed" && onRetry && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRetry();
          }}
          title="Retry sending"
          className="inline-flex items-center gap-0.5 text-red-500 hover:underline"
        >
          <RefreshCw size={11} />
          Retry
        </button>
      )}
      {m.local === "failed" && onDiscard && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDiscard();
          }}
          title="Remove"
          aria-label="Remove unsent message"
          className="inline-flex items-center text-wa-text-muted hover:text-wa-text"
        >
          <X size={12} />
        </button>
      )}
      <span>{tgBubbleTime(m.ts)}</span>
      {m.fromMe && <Ticks m={m} />}
    </>
  );
}

export function TgReplyQuote({
  replied,
  chatTitle,
  onClick,
}: {
  replied: TgMessage | null;
  chatTitle: string;
  onClick?: () => void;
}) {
  const who = replied ? (replied.fromMe ? "You" : replied.fromName || chatTitle) : null;
  const what = replied ? replied.text || tgTypeLabel(replied.type) : "Reply to a message";
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      disabled={!onClick}
      className="block w-full text-left mb-1 px-2 py-1 rounded-md border-l-[3px] border-wa-link bg-bg-base/20 hover:bg-bg-base/30 disabled:cursor-default"
    >
      {who && <div className="text-[12px] font-semibold text-wa-link truncate">{who}</div>}
      <div className={clsx("text-[12.5px] text-wa-text-muted line-clamp-2 whitespace-pre-wrap", !replied && "italic")}>
        {what}
      </div>
    </button>
  );
}

export function TgServicePill({ m }: { m: TgMessage }) {
  return (
    <div className="flex justify-center my-2">
      <div className="max-w-[85%] px-3 py-1 rounded-md bg-wa-panel/80 text-[12px] text-wa-text-muted text-center">
        {m.text || "Service message"}
      </div>
    </div>
  );
}

export function TgBubble({
  m,
  chatTitle,
  showSender,
  replied,
  onJumpTo,
  onOpenImage,
  onRetry,
  onDiscard,
}: {
  m: TgUiMessage;
  chatTitle: string;
  /** First bubble of a run: show the group sender / portal sender name. */
  showSender: boolean;
  /** The message this one replies to: null = not loaded, undefined = not a reply. */
  replied: TgMessage | null | undefined;
  onJumpTo: (msgId: string) => void;
  onOpenImage: (img: TgViewerImage) => void;
  onRetry?: () => void;
  onDiscard?: () => void;
}) {
  const me = m.fromMe;
  const hasMedia =
    m.type !== "text" &&
    m.type !== "service" &&
    m.type !== "location" &&
    m.type !== "contact" &&
    m.type !== "poll" &&
    m.type !== "other";
  const visual = m.type === "photo" || m.type === "video" || m.type === "gif" || m.type === "sticker";
  const info = m.type === "location" || m.type === "contact" || m.type === "poll" || m.type === "other";
  const senderName = !me && showSender ? m.fromName : null;
  const portalName = me && showSender ? m.sentBy?.name : null;
  const uploading = m.local === "pending" && typeof m.progress === "number" && hasMedia;
  const text = m.text || (info ? tgTypeLabel(m.type) : "");

  return (
    <div
      className={clsx(
        "relative min-w-0 text-[14.2px] leading-[19px] whitespace-pre-wrap [overflow-wrap:anywhere] text-wa-text rounded-bubble",
        "shadow-[var(--wa-bubble-shadow)]",
        me ? "bg-wa-out" : "bg-wa-in",
        visual ? "p-1 w-fit max-w-[85%] md:max-w-[320px]" : "pl-[9px] pr-[7px] pt-1.5 pb-2 max-w-[85%] md:max-w-[65%]",
      )}
    >
      {senderName && (
        <div className={clsx("text-[12.5px] font-semibold text-wa-link truncate", visual && "px-1.5 pt-0.5")}>
          {senderName}
        </div>
      )}
      {portalName && (
        <div className={clsx("text-[12px] font-semibold text-wa-out-tick truncate mb-0.5", visual && "px-1.5 pt-0.5")}>
          {portalName}
        </div>
      )}
      {m.forwardedFrom && (
        <div
          className={clsx(
            "mb-1 flex items-center gap-1 text-[11.5px] italic text-wa-text-muted",
            visual && "px-1.5 pt-0.5",
          )}
        >
          <CornerUpRight size={11} className="opacity-80 shrink-0" />
          <span className="truncate">Forwarded from {m.forwardedFrom}</span>
        </div>
      )}
      {replied !== undefined && (
        <div className={clsx(visual && "px-0.5")}>
          <TgReplyQuote
            replied={replied}
            chatTitle={chatTitle}
            onClick={replied ? () => onJumpTo(replied.msgId) : undefined}
          />
        </div>
      )}
      {hasMedia && (
        <div className="relative">
          <MediaBlock m={m} onOpenImage={onOpenImage} />
          {uploading && (
            <div className="absolute inset-x-1 bottom-1 h-1 rounded-full bg-bg-base/40 overflow-hidden">
              <div className="h-full bg-text-accent transition-[width]" style={{ width: `${m.progress}%` }} />
            </div>
          )}
        </div>
      )}
      {text ? (
        <div className={clsx("whitespace-pre-wrap [overflow-wrap:anywhere]", visual && "px-1.5 pb-0.5 pt-1", m.deletedAt && "text-red-500")}>
          {info && <InfoIcon type={m.type} />}
          {m.entities.length > 0 ? <EntityText text={text} entities={m.entities} /> : linkify(text, "l")}
          {/* Invisible copy of the meta keeps room at the end of the last line
              for the real meta (absolute, bottom-right). */}
          <span aria-hidden className="invisible select-none inline-flex items-center gap-1 ml-2.5 text-[11px] leading-none">
            <Meta m={m} onRetry={onRetry} onDiscard={onDiscard} />
          </span>
          <span
            className={clsx(
              "absolute flex items-center gap-1 text-[11px] text-wa-text-muted leading-none whitespace-nowrap",
              visual ? "bottom-[7px] right-[10px]" : "bottom-[5px] right-[7px]",
            )}
          >
            <Meta m={m} onRetry={onRetry} onDiscard={onDiscard} />
          </span>
        </div>
      ) : (
        <div className="flex justify-end items-center gap-1 px-1.5 pt-1 text-[11px] text-wa-text-muted leading-none">
          <Meta m={m} onRetry={onRetry} onDiscard={onDiscard} />
        </div>
      )}
    </div>
  );
}
