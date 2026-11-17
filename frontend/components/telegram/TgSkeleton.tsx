import { Skeleton } from "@/components/ui/Skeleton";

/** Chat-list rows while the first page of chats loads. */
export function TgChatListSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5">
          <Skeleton className="h-12 w-12 rounded-full shrink-0" />
          <div className="flex-1 min-w-0 space-y-2">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3 w-44" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Bubbles while a chat's messages load. */
export function TgMessagesSkeleton() {
  const rows: Array<{ me: boolean; w: string }> = [
    { me: false, w: "w-48" },
    { me: false, w: "w-64" },
    { me: true, w: "w-40" },
    { me: false, w: "w-56" },
    { me: true, w: "w-72" },
    { me: true, w: "w-32" },
    { me: false, w: "w-52" },
  ];
  return (
    <div aria-hidden className="px-4 md:px-10 py-4 space-y-3">
      {rows.map((r, i) => (
        <div key={i} className={r.me ? "flex justify-end" : "flex justify-start"}>
          <Skeleton className={`h-9 ${r.w} max-w-[80%] rounded-bubble`} />
        </div>
      ))}
    </div>
  );
}

/** The whole Telegram page while its route or config loads. */
export function TelegramSkeleton() {
  return (
    <div className="h-full w-full flex bg-wa-panel text-wa-text">
      <div className="flex w-full md:w-[360px] shrink-0 flex-col border-r border-wa-divider">
        <div className="h-16 border-b border-wa-divider px-4 flex items-center gap-3">
          <Skeleton className="h-9 w-9 rounded-full" />
          <Skeleton className="h-4 w-32" />
        </div>
        <div className="p-3">
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
        <div className="flex-1 overflow-hidden">
          <TgChatListSkeleton />
        </div>
      </div>
      <div className="hidden md:flex flex-1 flex-col bg-wa-chat">
        <div className="h-16 border-b border-wa-divider px-4 flex items-center gap-3 bg-wa-header">
          <Skeleton className="h-10 w-10 rounded-full" />
          <Skeleton className="h-4 w-40" />
        </div>
        <div className="flex-1 overflow-hidden">
          <TgMessagesSkeleton />
        </div>
      </div>
    </div>
  );
}
