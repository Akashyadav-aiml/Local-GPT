"use client";
import WhatsAppWidget from "@/components/WhatsAppWidget";

// Inline CRM-style inbox: takes the full height/width given by AppShell's
// <main>. WhatsAppWidget renders its own two-pane layout (list + chat) —
// nothing else to lay out here.
export default function WhatsAppPage() {
  return (
    <div className="h-full w-full min-h-0">
      <WhatsAppWidget />
    </div>
  );
}
