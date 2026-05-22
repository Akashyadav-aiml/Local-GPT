"use client";

/**
 * Circular avatar with initials fallback. Renders an <img> when `src` is
 * a usable URL, otherwise a colored disc with the participant's initials
 * (or a group icon for group chats).
 *
 * Failure modes — all silent, never block:
 *   * src empty / null   → initials disc immediately
 *   * <img> 404 / error  → swap to initials disc via onError
 *   * src is a /media/   → cookie-authed by the backend's requireAuth gate
 *     URL                  on express.static("/media", ...). Frontend's
 *                          next.config rewrites carry the cookie.
 */

import { useState } from "react";
import clsx from "clsx";
import { Users } from "lucide-react";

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
  const useImage = !!src && !errored;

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
      className={clsx(
        "rounded-full bg-wa-out text-wa-text flex items-center justify-center shrink-0 font-semibold select-none",
        className,
      )}
      style={style}
    >
      {isGroup ? (
        <Users size={Math.round(size * 0.5)} />
      ) : (
        <span style={{ fontSize: Math.round(size * 0.36) }}>
          {(initials || "?").slice(0, 2).toUpperCase()}
        </span>
      )}
    </div>
  );
}
