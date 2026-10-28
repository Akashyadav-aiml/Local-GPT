"use client";
import Link from "next/link";
import clsx from "clsx";
import { ChevronRight, FolderKey } from "lucide-react";
import { credentialCountLabel, type CredentialProject } from "@/lib/credentials";

export function CredentialProjectCard({ project }: { project: CredentialProject }) {
  const inactive = project.status === "inactive";
  const count = credentialCountLabel(project.credentialCount);
  return (
    <Link
      href={`/credentials/${encodeURIComponent(project.id)}`}
      aria-label={`${project.name}, ${count}${inactive ? ", inactive" : ""}`}
      className={clsx(
        "group flex items-start gap-3 rounded-xl border border-border-subtle bg-bg-surface p-5 transition-colors",
        // `border-text-accent/60` compiles to nothing: the tokens are bare
        // var() colors, so opacity modifiers don't apply. Mix explicitly.
        "hover:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)] hover:bg-bg-elevated",
        "focus-visible:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]",
        inactive && "opacity-60 hover:opacity-100 focus-visible:opacity-100",
      )}
    >
      <div className="min-w-0 flex-1">
        <h3 className="text-base font-semibold text-text-primary tracking-tight truncate">
          {project.name}
        </h3>
        <p className="mt-2 flex items-center gap-1.5 text-sm text-text-tertiary">
          <FolderKey size={15} className="shrink-0" aria-hidden />
          {count}
        </p>
      </div>
      <ChevronRight
        size={18}
        aria-hidden
        className="mt-0.5 shrink-0 text-text-tertiary transition-transform group-hover:translate-x-0.5 group-hover:text-text-primary"
      />
    </Link>
  );
}

export function CredentialProjectCardSkeleton() {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-5 animate-pulse" aria-hidden>
      <div className="h-4 w-36 rounded bg-bg-elevated" />
      <div className="mt-3 h-3 w-24 rounded bg-bg-elevated" />
    </div>
  );
}
