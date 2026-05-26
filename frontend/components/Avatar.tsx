"use client";

/**
 * Circular avatar with initials fallback. Renders an <img> when `src` is
 * a usable URL, otherwise a colored disc with the participant's initials.
 *
 * WhatsApp-style resolve order (set by callers, executed here):
 *   1. caller passes `src` — uploaded photo / cached WA profile pic
 *   2. <img> 404 / network error  → onError flips to initials
 *   3. initials prop               → first 1–2 letters of the name
 *   4. final "?"                   → guaranteed visible character
 *
 * The `isGroup` prop is kept for caller compatibility and accessibility
 * hints, but no longer switches the visual to a people-silhouette icon —
 * groups and individuals share the same initials fallback so role-based
 * differences in avatar fetching (admin vs operator) never leave a row
 * looking like a generic placeholder.
 *
 * Failure modes — all silent, never block:
 *   * src empty / whitespace / null → initials disc immediately
 *   * <img> 404 / error             → swap to initials disc via onError
 *   * src is a /media/ URL          → cookie-authed by the backend's
 *                                      requireAuth gate on
 *                                      express.static("/media", ...).
 *                                      Frontend's next.config rewrites
 *                                      carry the cookie.
 */

import { useState } from "react";
import clsx from "clsx";

export type AvatarProps = {
  /** Cached avatar URL (e.g. `/media/avatars/contacts/<jid>.jpg`). */
  src?: string | null;
  /** Accessible name for the image. Hidden when falling back to initials. */
  alt?: string;
  /** Short initials shown when no image is available. Falsy → "?". */
  initials?: string;
  /** Diameter in pixels. Default 40. */
  size?: number;
  /** Renders a generic group icon instead of initials when no image. */
  isGroup?: boolean;
  /** Extra classes applied to the outer element. */
  className?: string;
};

export default function Avatar({
  src,
  alt = "",
  initials,
  size = 40,
  isGroup = false,
  className,
}: AvatarProps) {
  const [errored, setErrored] = useState(false);
  const dim = `${size}px`;
  const style = { width: dim, height: dim } as const;
  // `.trim()` guards against whitespace-only src values produced by upstream
  // sources (HR profile rows with a blank photo_url string, auth-me payload
  // with " "). Without the trim, `!!" "` is true and we render an <img>
  // with an unresolvable url that never fires onError, leaving the disc
  // visually empty — no image, no initials fallback.
  const useImage = !!src?.trim() && !errored;

  if (useImage) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src!}
        alt={alt}
        loading="lazy"
        decoding="async"
        // object-cover keeps a non-square source from squishing; bg-wa-out
        // gives a sensible placeholder color while the image loads.
        className={clsx(
          "rounded-full object-cover shrink-0 bg-wa-out",
          className,
        )}
        style={style}
        onError={() => setErrored(true)}
      />
    );
  }

  return (
    <div
      role="img"
      aria-label={alt || "avatar"}
      data-is-group={isGroup ? "true" : undefined}
      className={clsx(
        "rounded-full bg-wa-out text-wa-text flex items-center justify-center shrink-0 font-semibold select-none",
        className,
      )}
      style={style}
    >
      {/* WhatsApp-style fallback: initials for everyone — groups and
          individuals alike. `.trim()` so a whitespace-only initials prop
          (e.g. a name that's a single space) doesn't render as a
          visually empty disc; we fall back to "?" instead. The outer
          `|| "?"` is a second guarantee that the disc always paints a
          visible character even if `.slice` / `.toUpperCase` produced an
          empty string for an unusual input. */}
      <span style={{ fontSize: Math.round(size * 0.36) }}>
        {((initials?.trim() || "?").slice(0, 2).toUpperCase()) || "?"}
      </span>
    </div>
  );
}
