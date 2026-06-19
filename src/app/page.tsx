"use client";

import { ChatArea } from "@/components/chat/chat-area";
import { Sidebar } from "@/components/sidebar/sidebar";

/**
 * The single application screen: a full-height flex row pairing the
 * conversation sidebar with the chat pane. The sidebar owns its own responsive
 * behaviour (inline column on desktop, hamburger + Sheet on mobile), so this
 * shell stays minimal.
 */
export default function Home() {
  return (
    <div className="flex h-dvh w-full overflow-hidden">
      <Sidebar />
      <main className="flex min-w-0 flex-1 flex-col">
        <ChatArea />
      </main>
    </div>
  );
}
