"use client";
import Link from "next/link";
import clsx from "clsx";
import { ArrowUpRight } from "lucide-react";
import { credentialCountLabel, type CredentialProject } from "@/lib/credentials";
import { ProjectTags } from "./ProjectTags";
import { ProjectMonogram } from "./ui";

// `border-text-accent/60` compiles to nothing: the tokens are bare var()
// colours, so opacity modifiers don't apply. Mix explicitly.
export const cardHover =
  "hover:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)] hover:bg-bg-elevated";

export function CredentialProjectCard({ project }: { project: CredentialProject }) {
  const inactive = project.status === "inactive";
  return (
    <Link
      href={`/credentials/${encodeURIComponent(project.id)}`}
      aria-label={`${project.name}, ${credentialCountLabel(project.credentialCount)}${inactive ? ", inactive" : ""}`}
      className={clsx(
        "group flex min-h-[184px] flex-col rounded-2xl border border-border-subtle bg-bg-surface p-5 transition-colors duration-200",
        cardHover,
        "focus-visible:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)]",
        inactive && "opacity-60 hover:opacity-100 focus-visible:opacity-100",
      )}
    >
      <div className="flex items-start gap-4">
        <ProjectMonogram name={project.name} />
        <div className="min-w-0 flex-1 pt-0.5">
          <h3 className="truncate text-lg font-semibold tracking-tight text-text-primary">{project.name}</h3>
          {project.tags.length > 0 ? (
            <ProjectTags tags={project.tags} max={3} className="mt-2" />
          ) : (
            <p className="mt-1.5 text-sm text-text-disabled">No modules</p>
          )}
        </div>
      </div>
      <div className="mt-auto flex items-end justify-between gap-3 pt-6">
        <p className="flex items-baseline gap-2">
          <span className="text-[2rem] font-semibold leading-none tabular-nums tracking-tight text-text-primary">
            {project.credentialCount}
          </span>
          <span className="text-sm font-medium text-text-tertiary">
            {project.credentialCount === 1 ? "credential" : "credentials"}
          </span>
        </p>
        <span
          aria-hidden
          className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-border-subtle text-text-tertiary transition-colors duration-200 group-hover:border-transparent group-hover:bg-text-accent group-hover:text-bg-base"
        >
          <ArrowUpRight size={18} />
        </span>
      </div>
    </Link>
  );
}

export function CredentialProjectCardSkeleton() {
  return (
    <div className="flex min-h-[184px] flex-col rounded-2xl border border-border-subtle bg-bg-surface p-5 animate-pulse" aria-hidden>
      <div className="flex items-start gap-4">
        <div className="h-11 w-11 rounded-xl bg-bg-elevated" />
        <div className="flex-1 space-y-2.5 pt-1">
          <div className="h-4 w-36 rounded bg-bg-elevated" />
          <div className="h-4 w-24 rounded bg-bg-elevated" />
        </div>
      </div>
      <div className="mt-auto flex items-end justify-between pt-6">
        <div className="h-8 w-24 rounded bg-bg-elevated" />
        <div className="h-10 w-10 rounded-full bg-bg-elevated" />
      </div>
    </div>
  );
}
