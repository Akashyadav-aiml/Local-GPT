import { Suspense } from "react";
import { TelegramPage } from "@/components/telegram/TelegramPage";
import { TelegramSkeleton } from "@/components/telegram/TgSkeleton";

export const metadata = {
  title: "Telegram · 4XBO",
};

// Company Telegram inbox (docs/telegram-inbox-plan.md). The Suspense boundary
// is required: TelegramPage reads `useSearchParams` (the `?chat=<peerId>` deep
// link), which Next 14 refuses to prerender un-suspended.
export default function Page() {
  return (
    <div className="h-full w-full min-h-0">
      <Suspense fallback={<TelegramSkeleton />}>
        <TelegramPage />
      </Suspense>
    </div>
  );
}
