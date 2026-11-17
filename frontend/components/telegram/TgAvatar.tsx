"use client";
import { useState } from "react";
import clsx from "clsx";
import { tgInitials, tgPhotoUrl } from "@/lib/telegram";

/** Chat photo from the server, or initials when there is none (or it fails). */
export function TgAvatar({
  peerId,
  title,
  hasPhoto,
  size = 48,
  className,
}: {
  peerId: string;
  title: string;
  hasPhoto: boolean;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size };
  if (hasPhoto && !failed) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={tgPhotoUrl(peerId)}
        alt=""
        loading="lazy"
        width={size}
        height={size}
        style={style}
        onError={() => setFailed(true)}
        className={clsx("shrink-0 rounded-full object-cover bg-bg-elevated", className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ ...style, fontSize: Math.max(11, Math.round(size * 0.36)) }}
      className={clsx(
        "shrink-0 rounded-full bg-bg-elevated text-text-secondary font-semibold inline-flex items-center justify-center select-none",
        className,
      )}
    >
      {tgInitials(title)}
    </span>
  );
}
