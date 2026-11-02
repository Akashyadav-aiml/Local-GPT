"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  X,
  ChevronLeft,
  ChevronRight,
  Download,
  ZoomIn,
  ZoomOut,
  FileText,
} from "lucide-react";
import { createPortal } from "react-dom";
import type { Message } from "@/lib/types";
import { mediaUrl, lazyMediaUrl } from "@/lib/api";

// WhatsApp-Web-style in-app lightbox. Renders as a fixed overlay above the
// chat — no route change, no remount of MessageBubble, so scroll position
// and chat state survive untouched. Wraps the chat tree in a context so
// MediaSlot / ImageMedia / InlineMedia can open the viewer without prop
// drilling through 4 levels of components.

/** What the viewer needs from a row; a full chat Message satisfies it. */
export type ViewerItem = Pick<
  Message,
  "id" | "chatId" | "type" | "mediaUrl" | "mediaDownloaded" | "filename" | "mimetype"
>;

type Ctx = { open: (m: ViewerItem) => void };
const MediaCtx = createContext<Ctx | null>(null);
export function useMediaViewer() {
  return useContext(MediaCtx);
}

// Items eligible for prev/next nav inside the viewer. Audio is excluded —
// voice notes already play inline in the bubble; opening a fullscreen
// "audio viewer" with no visual content would be jarring.
const NAVIGABLE = new Set(["image", "video", "sticker"]);

export function MediaViewerProvider({
  sessionId,
  messages,
  children,
}: {
  sessionId: string;
  messages: ViewerItem[];
  children: React.ReactNode;
}) {
  const [active, setActive] = useState<ViewerItem | null>(null);

  const navList = useMemo(
    () => messages.filter((m) => NAVIGABLE.has(m.type)),
    [messages]
  );

  // If the active message disappears from the underlying list (delete-for-
  // me, chat switch) close the viewer cleanly.
  useEffect(() => {
    if (!active) return;
    const still = messages.some((m) => m.id === active.id);
    if (!still) setActive(null);
  }, [messages, active]);

  const close = useCallback(() => setActive(null), []);

  const go = useCallback(
    (dir: 1 | -1) => {
      setActive((cur) => {
        if (!cur) return cur;
        const i = navList.findIndex((x) => x.id === cur.id);
        if (i === -1) return cur;
        const next = navList[i + dir];
        return next ?? cur;
      });
    },
    [navList]
  );

  useEffect(() => {
    if (!active) return;
    function onKey(e: KeyboardEvent) {
      // Mark Escape consumed: the widget's window-level Esc handler treats an
      // unclaimed Escape as "go back", which would also close the chat or the
      // Contact info panel behind the viewer.
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, close, go]);

  const ctx = useMemo<Ctx>(() => ({ open: setActive }), []);

  let hasPrev = false;
  let hasNext = false;
  if (active && NAVIGABLE.has(active.type)) {
    const i = navList.findIndex((x) => x.id === active.id);
    hasPrev = i > 0;
    hasNext = i >= 0 && i < navList.length - 1;
  }

  return (
    <MediaCtx.Provider value={ctx}>
      {children}
      {/* Portaled to <body>: a fixed overlay inside a transformed ancestor
          (the sliding Contact info panel) would be trapped inside it. */}
      {active &&
        typeof document !== "undefined" &&
        createPortal(
          <Viewer
            key={active.id}
            sessionId={sessionId}
            m={active}
            hasPrev={hasPrev}
            hasNext={hasNext}
            onPrev={() => go(-1)}
            onNext={() => go(1)}
            onClose={close}
          />,
          document.body
        )}
    </MediaCtx.Provider>
  );
}

// Viewing uses the static /media file when it is already on disk. A download
// always goes through the company media route with ?download=1: it sends
// Content-Disposition: attachment with the real filename, which the Android
// app needs (its WebView opens an inline image instead of downloading it) and
// which names the file properly everywhere else.
function resolveSrc(sessionId: string, m: ViewerItem, download = false): string {
  if (!download && m.mediaUrl && m.mediaDownloaded !== false) {
    return mediaUrl(m.mediaUrl);
  }
  return lazyMediaUrl(sessionId, m.chatId, m.id, download);
}

function titleFor(m: ViewerItem): string {
  if (m.filename) return m.filename;
  if (m.type === "image") return "Photo";
  if (m.type === "video") return "Video";
  if (m.type === "audio") return "Audio";
  if (m.type === "sticker") return "Sticker";
  return "Document";
}

function Viewer({
  sessionId,
  m,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
}: {
  sessionId: string;
  m: ViewerItem;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const src = resolveSrc(sessionId, m, false);
  const dlSrc = resolveSrc(sessionId, m, true);
  const [zoom, setZoom] = useState(1);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Media viewer"
      className="fixed inset-0 z-[60] bg-black/90 flex flex-col"
      onClick={onClose}
    >
      <header
        className="flex items-center gap-2 px-3 py-2 text-white/90 text-sm shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close viewer"
          title="Close (Esc)"
          className="w-10 h-10 inline-flex items-center justify-center rounded-full hover:bg-white/10 active:bg-white/20 transition-colors"
        >
          <X size={20} />
        </button>
        <div className="flex-1 min-w-0 truncate font-medium">{titleFor(m)}</div>
        {(m.type === "image" || m.type === "sticker") && (
          <>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
              aria-label="Zoom out"
              title="Zoom out"
              className="w-10 h-10 inline-flex items-center justify-center rounded-full hover:bg-white/10 active:bg-white/20 transition-colors"
            >
              <ZoomOut size={18} />
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
              aria-label="Zoom in"
              title="Zoom in"
              className="w-10 h-10 inline-flex items-center justify-center rounded-full hover:bg-white/10 active:bg-white/20 transition-colors"
            >
              <ZoomIn size={18} />
            </button>
          </>
        )}
        <a
          href={dlSrc}
          download={m.filename || ""}
          aria-label="Download"
          title="Download"
          className="w-10 h-10 inline-flex items-center justify-center rounded-full hover:bg-white/10 active:bg-white/20 transition-colors"
          onClick={(e) => e.stopPropagation()}
        >
          <Download size={18} />
        </a>
      </header>
      <div
        className="flex-1 relative overflow-hidden flex items-center justify-center"
        onClick={onClose}
      >
        {hasPrev && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPrev();
            }}
            aria-label="Previous media"
            title="Previous (←)"
            className="absolute left-3 top-1/2 -translate-y-1/2 z-10 w-11 h-11 inline-flex items-center justify-center rounded-full bg-black/40 text-white hover:bg-black/60 transition-colors"
          >
            <ChevronLeft size={26} />
          </button>
        )}
        {hasNext && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onNext();
            }}
            aria-label="Next media"
            title="Next (→)"
            className="absolute right-3 top-1/2 -translate-y-1/2 z-10 w-11 h-11 inline-flex items-center justify-center rounded-full bg-black/40 text-white hover:bg-black/60 transition-colors"
          >
            <ChevronRight size={26} />
          </button>
        )}
        <div
          className="max-w-full max-h-full flex items-center justify-center"
          onClick={(e) => e.stopPropagation()}
        >
          {(m.type === "image" || m.type === "sticker") && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={src}
              alt={titleFor(m)}
              draggable={false}
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: "center",
                transition: "transform 0.15s ease",
              }}
              className="max-w-[95vw] max-h-[85vh] object-contain select-none"
            />
          )}
          {m.type === "video" && (
            <video
              src={src}
              controls
              autoPlay
              playsInline
              className="max-w-[95vw] max-h-[85vh] bg-black"
            />
          )}
          {m.type === "audio" && (
            <div className="bg-bg-surface rounded-lg p-6 max-w-md w-[90vw]">
              <div className="text-text-primary text-sm font-medium mb-3 truncate">
                {titleFor(m)}
              </div>
              <audio src={src} controls autoPlay className="w-full" />
            </div>
          )}
          {m.type === "document" && (
            <DocumentView
              src={src}
              dlSrc={dlSrc}
              filename={m.filename || ""}
              mimetype={m.mimetype || ""}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function DocumentView({
  src,
  dlSrc,
  filename,
  mimetype,
}: {
  src: string;
  dlSrc: string;
  filename: string;
  mimetype: string;
}) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const previewable =
    ext === "pdf" ||
    ext === "txt" ||
    ext === "csv" ||
    mimetype === "application/pdf" ||
    mimetype.startsWith("text/");
  if (previewable) {
    return (
      <iframe
        src={src}
        title={filename || "document"}
        className="bg-white w-[95vw] h-[85vh] rounded-md"
      />
    );
  }
  return (
    <div className="bg-bg-surface rounded-lg p-8 max-w-md text-center">
      <FileText
        size={48}
        className="mx-auto mb-3 text-text-tertiary"
        aria-hidden
      />
      <div className="text-text-primary font-medium truncate mb-1">
        {filename || "Document"}
      </div>
      <div className="text-text-tertiary text-sm mb-4">
        Preview not supported for this file type.
      </div>
      <a
        href={dlSrc}
        download={filename || ""}
        className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-text-accent text-bg-base font-medium hover:opacity-90 transition-opacity"
      >
        <Download size={16} /> Download
      </a>
    </div>
  );
}
