"use client";
// Clickable-URL rendering for chat message bodies.
//
// This module ONLY turns URL substrings inside already-rendered plain text into
// safe external links. It is called from ChatPanel's `MessageBodyText` on the
// non-mention text segments, so mentions, alignment, reactions, replies and
// edited-message rendering are all left exactly as they were.
//
// Web  : <a target="_blank" rel="noopener noreferrer"> → opens a new tab.
// Native (Capacitor Android): the tap calls window.open, which reaches
//        MainActivity's onCreateWindow (APK 1.0.4+) and opens the phone's
//        default browser; the chat WebView is never navigated away. Older APKs
//        have no new-window handler, so the link may not open there.
// Windows app (Tauri): the anchor's target="_blank" reaches the shell's
//        new-window handler, which opens the default browser (desktop 1.0.2+;
//        older shells open nothing).

import { type MouseEvent, type ReactNode } from "react";
import { isNativeApp } from "@/lib/native/capacitor";

// Match http(s):// URLs and bare www. URLs only. This is intentionally narrow:
// because nothing else can match, "javascript:", "data:", "file:", "vbscript:"
// and every other scheme are structurally impossible to turn into a link
// (security layer #1 — scheme allow-list by construction).
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;

// Sentence punctuation / closing brackets that follow a URL in prose and are
// almost never part of it. Peeled off the match and rendered as plain text so
// the link target stays clean (e.g. "see https://x.com." → link is "https://x.com").
const TRAILING_PUNCT = /[.,;:!?)\]}'"»…]+$/;

/**
 * Build a safe href or return null. Security layer #2: even though the regex
 * already restricts schemes, we re-parse with the URL constructor and hard-fail
 * anything that isn't http/https. A bare "www." host is upgraded to https://.
 */
function safeHref(raw: string): string | null {
  const candidate = /^www\./i.test(raw) ? `https://${raw}` : raw;
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

function handleLinkClick(e: MouseEvent<HTMLAnchorElement>, href: string) {
  // Keep the tap from bubbling to any message-level click handler
  // (selection / reply / context menu).
  e.stopPropagation();
  if (isNativeApp()) {
    // Capacitor: prevent the in-WebView navigation and hand the URL to the OS,
    // which opens it in the default browser while the chat stays mounted.
    e.preventDefault();
    window.open(href, "_blank", "noopener,noreferrer");
  }
  // Web: fall through — the anchor's target="_blank" opens a new tab.
}

/**
 * Split a PLAIN-TEXT segment into a mix of strings and clickable <a> nodes.
 * Only ever receives non-mention text from `MessageBodyText`. Returns bare
 * strings for the prose (React renders these in an array without a key warning)
 * and keyed anchors for the links.
 *
 * @param text      a non-mention text segment
 * @param keyPrefix unique-per-segment prefix so anchor React keys never collide
 */
export function linkify(text: string, keyPrefix: string): ReactNode[] {
  if (!text) return [];
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  URL_RE.lastIndex = 0; // reset — module-level /g regex is reused across calls
  while ((match = URL_RE.exec(text)) !== null) {
    const start = match.index;
    const full = match[0];
    const trail = full.match(TRAILING_PUNCT)?.[0] ?? "";
    const urlText = trail ? full.slice(0, full.length - trail.length) : full;
    const href = safeHref(urlText);

    if (start > last) out.push(text.slice(last, start));

    if (href) {
      out.push(
        <a
          key={`${keyPrefix}-${key++}`}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => handleLinkClick(e, href)}
          className="text-wa-link underline underline-offset-2 break-all hover:opacity-80"
        >
          {urlText}
        </a>
      );
    } else {
      // Not a safe http/https URL → leave the raw text exactly as it was.
      out.push(urlText);
    }
    if (trail) out.push(trail);
    last = start + full.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
