"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { EllipsisVertical, KeyRound, Pencil, Power } from "lucide-react";
import type { CredentialProject } from "@/lib/credentials";
import { cardHover } from "./CredentialProjectCard";
import { ProjectTags } from "./ProjectTags";
import { ProjectMonogram, StatusPill } from "./ui";

const menuItemBase =
  "w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium text-left rounded-lg hover:bg-bg-base focus-visible:bg-bg-base";
const menuItem = `${menuItemBase} text-text-secondary hover:text-text-primary`;

/**
 * Projects-page card. The name is a stretched link to the project's
 * credentials; the ⋮ menu sits above it so it stays separately clickable.
 */
export function ProjectCard({
  project,
  onEdit,
  onToggleStatus,
}: {
  project: CredentialProject;
  onEdit: (p: CredentialProject) => void;
  onToggleStatus: (p: CredentialProject) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const inactive = project.status === "inactive";

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  return (
    <article
      className={clsx(
        "group relative flex min-h-[200px] flex-col rounded-2xl border border-border-subtle bg-bg-surface p-5 transition-colors duration-200",
        cardHover,
        inactive && "opacity-60 hover:opacity-100 focus-within:opacity-100",
      )}
    >
      <div className="flex items-start gap-4">
        <ProjectMonogram name={project.name} />
        <h3 className="min-w-0 flex-1 pt-2 text-lg font-semibold leading-tight tracking-tight text-text-primary break-words">
          <Link
            href={`/credentials/${project.id}`}
            className="outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:shadow-[var(--focus-ring)]"
          >
            {project.name}
          </Link>
        </h3>
        <div ref={menuRef} className="relative z-10 -mr-2 -mt-1">
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`Actions for ${project.name}`}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-bg-base hover:text-text-primary"
          >
            <EllipsisVertical size={18} />
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute right-0 mt-1 w-52 rounded-xl border border-border-subtle bg-bg-elevated p-1.5"
            >
              <Link role="menuitem" href={`/credentials/${project.id}`} className={menuItem}>
                <KeyRound size={15} aria-hidden /> View credentials
              </Link>
              <button
                role="menuitem"
                type="button"
                className={menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  onEdit(project);
                }}
              >
                <Pencil size={15} aria-hidden /> Edit project
              </button>
              <button
                role="menuitem"
                type="button"
                className={menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  onToggleStatus(project);
                }}
              >
                <Power size={15} aria-hidden /> {inactive ? "Mark active" : "Mark inactive"}
              </button>
            </div>
          )}
        </div>
      </div>

      {project.tags.length > 0 ? (
        <ProjectTags tags={project.tags} className="mt-4" />
      ) : (
        <p className="mt-4 text-sm text-text-disabled">No modules</p>
      )}

      <div aria-hidden className="min-h-5 flex-1" />
      <div className="flex items-end justify-between gap-3 border-t border-border-subtle pt-4">
        <p className="flex items-baseline gap-2">
          <span className="text-[2rem] font-semibold leading-none tabular-nums tracking-tight text-text-primary">
            {project.credentialCount}
          </span>
          <span className="text-sm font-medium text-text-tertiary">
            {project.credentialCount === 1 ? "credential" : "credentials"}
          </span>
        </p>
        <StatusPill inactive={inactive} />
      </div>
    </article>
  );
}

export function ProjectCardSkeleton() {
  return (
    <div className="flex min-h-[200px] flex-col rounded-2xl border border-border-subtle bg-bg-surface p-5 animate-pulse" aria-hidden>
      <div className="flex items-start gap-4">
        <div className="h-11 w-11 rounded-xl bg-bg-elevated" />
        <div className="mt-2 h-5 w-40 rounded bg-bg-elevated" />
      </div>
      <div className="mt-4 flex gap-1.5">
        <div className="h-5 w-16 rounded bg-bg-elevated" />
        <div className="h-5 w-24 rounded bg-bg-elevated" />
      </div>
      <div className="mt-auto flex items-end justify-between border-t border-border-subtle pt-4">
        <div className="h-8 w-24 rounded bg-bg-elevated" />
        <div className="h-6 w-16 rounded-full bg-bg-elevated" />
      </div>
    </div>
  );
}
