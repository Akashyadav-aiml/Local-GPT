"use client";

/**
 * Route-level loading skeletons, used by Next.js `loading.tsx` Suspense
 * boundaries. They render during navigation / initial segment load so the
 * user never sees blank content or a layout shift. Presentation only — these
 * never fetch data or alter any page logic. Built on the existing
 * Skeleton/SkeletonCard primitives (pulse animation) for visual consistency.
 */

import { Skeleton, SkeletonCard } from "./Skeleton";
import { BrandedLoader } from "./AppBootScreen";

/** Generic content page: title + stat cards + a list/table block. */
export function PageSkeleton() {
  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <Skeleton className="h-7 w-44" />
      <Skeleton className="h-4 w-28 mt-2" />

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-6">
        <SkeletonCard />
        <SkeletonCard />
        <SkeletonCard />
      </div>

      <div className="mt-6 bg-bg-surface border border-border-subtle rounded-lg divide-y divide-border-subtle overflow-hidden">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3.5">
            <Skeleton className="h-9 w-9 rounded-full shrink-0" />
            <div className="flex-1 min-w-0 space-y-2">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="h-6 w-16 rounded-full shrink-0" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Single-column form page (New employee, change password, settings). */
export function FormSkeleton() {
  return (
    <div className="max-w-md mx-auto px-6 py-8">
      <Skeleton className="h-7 w-44" />
      <Skeleton className="h-4 w-64 mt-2" />
      <div className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-5 mt-6">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="space-y-1.5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-9 w-full" />
          </div>
        ))}
        <div className="flex justify-end gap-3 pt-2">
          <Skeleton className="h-9 w-20" />
          <Skeleton className="h-9 w-32" />
        </div>
      </div>
    </div>
  );
}

/** Employees directory: header + filter bar + rows. */
export function EmployeesSkeleton() {
  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-6">
        <div className="space-y-2">
          <Skeleton className="h-7 w-40" />
          <Skeleton className="h-4 w-20" />
        </div>
        <Skeleton className="h-9 w-36" />
      </div>
      <Skeleton className="h-14 w-full rounded-lg mb-4" />
      <div className="bg-bg-surface border border-border-subtle rounded-lg divide-y divide-border-subtle overflow-hidden">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3.5">
            <div className="flex-1 min-w-0 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-48" />
            </div>
            <Skeleton className="h-6 w-16 rounded-full shrink-0" />
            <Skeleton className="h-4 w-20 shrink-0 hidden sm:block" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** WhatsApp inbox: two-pane (chat list + branded panel loader). */
export function WhatsAppSkeleton() {
  return (
    <div className="h-full w-full flex bg-wa-panel text-wa-text">
      <div className="hidden md:flex md:w-[320px] shrink-0 flex-col border-r border-wa-divider">
        <div className="h-16 border-b border-wa-divider px-4 flex items-center">
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="p-3">
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
        <div className="flex-1 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-2.5">
              <Skeleton className="h-12 w-12 rounded-full shrink-0" />
              <div className="flex-1 min-w-0 space-y-2">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-3 w-44" />
              </div>
            </div>
          ))}
        </div>
      </div>
      <BrandedLoader label="Loading inbox…" className="flex-1" />
    </div>
  );
}
