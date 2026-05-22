"use client";
import { Suspense } from "react";
import WhatsAppWidget from "@/components/WhatsAppWidget";

// Inline CRM-style inbox: takes the full height/width given by AppShell's
// <main>. WhatsAppWidget renders its own two-pane layout (list + chat) —
// nothing else to lay out here.
//
// Suspense boundary is required because WhatsAppWidget reads `useSearchParams`
// (the `?chat=<jid>` deep link from a desktop-notification click); Next 14
// fails the build for an un-suspended useSearchParams during prerender.
export default function WhatsAppPage() {
  return (
    <div className="h-full w-full min-h-0">
      <Suspense fallback={null}>
        <WhatsAppWidget />
      </Suspense>
    </div>
  );
}
