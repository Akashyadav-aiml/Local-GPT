"use client";
import type { RefObject } from "react";
import clsx from "clsx";
import { Skeleton } from "@/components/ui/Skeleton";

export type ScanStatus = "loading" | "scanning" | "checking" | "done" | "error";

const STATUS_LABEL: Record<ScanStatus, string> = {
  loading: "Starting camera",
  scanning: "Scanning",
  checking: "Verifying",
  done: "Verified",
  error: "Paused",
};

// The 28 px grid behind the scan, drawn with the scanner token (no hex here).
const GRID_STYLE = {
  backgroundImage:
    "linear-gradient(var(--face-scan-faint) 1px, transparent 1px), linear-gradient(90deg, var(--face-scan-faint) 1px, transparent 1px)",
  backgroundSize: "28px 28px",
} as const;

/**
 * Face scanner preview: the live selfie camera with a biometric HUD on top
 * (blue tint, grid, corner brackets, a sweeping scan line and the live face
 * mesh drawn by FaceCapture into `meshRef`). The video and the mesh canvas
 * are mirrored with CSS only (people expect a mirror); frames are captured
 * from the raw, unmirrored video (lib/face-capture.ts captureFrame).
 */
export function FaceCamera({
  videoRef,
  meshRef,
  progress,
  status,
  width = 272,
}: {
  videoRef: RefObject<HTMLVideoElement>;
  meshRef: RefObject<HTMLCanvasElement>;
  /** 0..1 */
  progress: number;
  status: ScanStatus;
  width?: number;
}) {
  const p = Math.max(0, Math.min(1, progress));
  const done = status === "done";
  const bracket = clsx("absolute h-7 w-7", done ? "border-status-online" : "border-face-scan");
  return (
    <div
      className="relative mx-auto shrink-0 overflow-hidden rounded-2xl bg-face-hud ring-1 ring-face-faint"
      style={{ width, height: Math.round(width * 1.18) }}
    >
      <video
        ref={videoRef}
        playsInline
        muted
        autoPlay
        className="absolute inset-0 h-full w-full object-cover -scale-x-100"
      />
      <div className="pointer-events-none absolute inset-0 bg-face-tint" aria-hidden />
      <div className="pointer-events-none absolute inset-0 opacity-70" style={GRID_STYLE} aria-hidden />
      <canvas ref={meshRef} className="pointer-events-none absolute inset-0 h-full w-full -scale-x-100" aria-hidden />

      {status === "scanning" && (
        <div className="face-scan-line pointer-events-none absolute inset-x-0 h-10" aria-hidden />
      )}

      {/* Corner brackets framing the face. */}
      <div className="pointer-events-none absolute inset-5" aria-hidden>
        <span className={clsx(bracket, "left-0 top-0 rounded-tl-md border-l-2 border-t-2")} />
        <span className={clsx(bracket, "right-0 top-0 rounded-tr-md border-r-2 border-t-2")} />
        <span className={clsx(bracket, "bottom-0 left-0 rounded-bl-md border-b-2 border-l-2")} />
        <span className={clsx(bracket, "bottom-0 right-0 rounded-br-md border-b-2 border-r-2")} />
      </div>

      {/* Status chip. */}
      <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-full bg-face-tint px-2 py-0.5 ring-1 ring-face-faint">
        <span
          className={clsx(
            "h-1.5 w-1.5 rounded-full",
            done ? "bg-status-online" : status === "error" ? "bg-status-offline" : "bg-face-scan animate-pulse",
          )}
          aria-hidden
        />
        <span className={clsx("text-[10px] font-semibold uppercase tracking-[0.14em]", done ? "text-status-online" : "text-face-scan")}>
          {STATUS_LABEL[status]}
        </span>
      </div>

      {/* Progress through the steps. */}
      <div className="absolute inset-x-5 bottom-3 h-1 overflow-hidden rounded-full bg-face-faint" aria-hidden>
        <div
          className={clsx("h-full rounded-full transition-[width] duration-300", done ? "bg-status-online" : "bg-face-scan")}
          style={{ width: `${(done ? 1 : p) * 100}%` }}
        />
      </div>

      {status === "loading" && <Skeleton className="absolute inset-0 rounded-2xl" />}
    </div>
  );
}
