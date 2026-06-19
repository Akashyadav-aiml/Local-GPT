import { Skeleton } from "@/components/ui/skeleton";

/**
 * Full-screen route loading fallback. Mirrors the app shell layout (sidebar +
 * chat pane) with skeletons so the transition into the real UI is seamless.
 */
export default function Loading() {
  return (
    <div
      className="flex h-dvh w-full overflow-hidden"
      role="status"
      aria-busy="true"
      aria-label="Loading Ollama Chat"
    >
      {/* Sidebar placeholder (desktop only). */}
      <aside className="hidden w-[260px] shrink-0 flex-col gap-3 border-r border-sidebar-border bg-sidebar p-3 md:flex lg:w-[280px]">
        <Skeleton className="h-9 w-full rounded-md" />
        <Skeleton className="h-9 w-full rounded-md" />
        <div className="mt-2 flex flex-col gap-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-8 w-full rounded-md" />
          ))}
        </div>
      </aside>

      {/* Chat pane placeholder. */}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 md:px-6">
          <Skeleton className="h-8 w-40" />
        </header>
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="flex w-full max-w-3xl flex-col gap-6">
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-28 w-3/4 rounded-xl" />
            <Skeleton className="h-20 w-full rounded-xl" />
          </div>
        </div>
        <div className="shrink-0 border-t border-border p-4 md:px-6">
          <Skeleton className="mx-auto h-12 w-full max-w-3xl rounded-xl" />
        </div>
      </main>

      <span className="sr-only">Loading…</span>
    </div>
  );
}
