"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { EllipsisVertical, KeyRound, Pencil, Power, Trash2 } from "lucide-react";
import { credentialCountLabel, type CredentialProject } from "@/lib/credentials";
import { ProjectTags } from "./ProjectTags";

const menuItemBase =
  "w-full flex items-center gap-2.5 px-3 py-2 text-sm text-left hover:bg-bg-elevated focus-visible:bg-bg-elevated";
const menuItem = `${menuItemBase} text-text-secondary hover:text-text-primary`;
const dangerItem = `${menuItemBase} text-status-offline`;

/**
 * Projects-page card. The name is a stretched link to the project's
 * credentials; the ⋮ menu sits above it so it stays separately clickable.
 */
export function ProjectCard({
  project,
  onEdit,
  onToggleStatus,
  onDelete,
}: {
  project: CredentialProject;
  onEdit: (p: CredentialProject) => void;
  onToggleStatus: (p: CredentialProject) => void;
  // Credentials admins only; leave unset to hide Delete project.
  onDelete?: (p: CredentialProject) => void;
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

  const rows: [string, React.ReactNode][] = [
    [
      "Status",
      <span key="s" className={inactive ? "text-text-tertiary" : "text-status-online"}>
        {inactive ? "Inactive" : "Active"}
      </span>,
    ],
  ];

  return (
    <article
      className={clsx(
        "group relative flex flex-col rounded-xl border border-border-subtle bg-bg-surface p-5 transition-colors",
        "border-l-[3px] hover:bg-bg-elevated",
        inactive
          ? "border-l-[var(--border-subtle)] opacity-70 hover:opacity-100"
          : "border-l-[var(--text-accent)]",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 text-lg font-semibold text-text-primary tracking-tight break-words">
          <Link
            href={`/credentials/${project.id}`}
            className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:shadow-[var(--focus-ring)]"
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
            className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-base hover:text-text-primary transition-colors"
          >
            <EllipsisVertical size={18} />
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute right-0 mt-1 w-48 py-1 rounded-lg border border-border-subtle bg-bg-surface shadow-xl"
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
              {onDelete && (
                <button
                  role="menuitem"
                  type="button"
                  className={dangerItem}
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete(project);
                  }}
                >
                  <Trash2 size={15} aria-hidden /> Delete project
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <ProjectTags tags={project.tags} className="mt-3" />

      <dl className="mt-4 space-y-1.5 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3">
            <dt className="text-text-tertiary">{k}:</dt>
            <dd className="font-medium text-text-primary text-right">{v}</dd>
          </div>
        ))}
      </dl>

      <p className="mt-4 pt-3 border-t border-border-subtle text-[13px] text-text-tertiary">
        {credentialCountLabel(project.credentialCount)}
      </p>
    </article>
  );
}

export function ProjectCardSkeleton() {
  return (
    <div className="rounded-xl border border-border-subtle border-l-[3px] bg-bg-surface p-5 animate-pulse" aria-hidden>
      <div className="h-5 w-40 rounded bg-bg-elevated" />
      <div className="mt-3 flex gap-1.5">
        <div className="h-5 w-16 rounded bg-bg-elevated" />
        <div className="h-5 w-24 rounded bg-bg-elevated" />
      </div>
      <div className="mt-4 space-y-2">
        <div className="h-4 rounded bg-bg-elevated" />
        <div className="h-4 rounded bg-bg-elevated" />
        <div className="h-4 rounded bg-bg-elevated" />
      </div>
    </div>
  );
}
