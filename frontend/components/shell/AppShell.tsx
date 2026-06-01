"use client";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/components/AuthGate";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";

const HIDDEN_PATHS = new Set(["/login", "/forgot-password"]);

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const path = usePathname() || "";
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);

  // Land users directly on the WhatsApp inbox on first auth'd page load (the
  // root "/" splash isn't useful for an inbox-first portal). One-shot ref
  // guard prevents re-firing when the user later navigates elsewhere.
  const autoNavigatedRef = useRef(false);
  useEffect(() => {
    if (autoNavigatedRef.current) return;
    if (!user || HIDDEN_PATHS.has(path)) return;
    if (path !== "/") return;
    autoNavigatedRef.current = true;
    router.replace("/whatsapp");
  }, [user, path, router]);

  // Login/forgot-password: full-bleed, no chrome.
  if (!user || HIDDEN_PATHS.has(path)) {
    return <>{children}</>;
  }

  const isAdmin = user.role === "admin";

  return (
    // `h-[100dvh]` accounts for iOS Safari's URL-bar height swing. Without
    // it, the composer sits below the visible viewport when the bar
    // collapses on scroll. `overflow-hidden` keeps body scroll locked to
    // the inner chat-thread scroll container — the WhatsApp panel must
    // never bubble its scroll up to the document.
    <div className="app-safe-top flex h-[100dvh] overflow-hidden bg-bg-base">
      <Sidebar
        isAdmin={isAdmin}
        mobileOpen={mobileOpen}
        onMobileClose={() => setMobileOpen(false)}
      />
      <div className="flex-1 flex flex-col min-w-0">
        <Topbar onMobileMenu={() => setMobileOpen(true)} />
        <main className="flex-1 overflow-y-auto min-h-0">{children}</main>
      </div>
    </div>
  );
}
