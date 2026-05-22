"use client";
import Link from "next/link";
import { Building2, Users, Activity, ChevronRight } from "lucide-react";
import { useAuth } from "@/components/AuthGate";

const CARDS = [
  {
    href: "/admin/users",
    Icon: Users,
    title: "Portal users",
    body: "Roles, enable/disable, password reset.",
  },
  {
    href: "/admin/departments",
    Icon: Building2,
    title: "Departments",
    body: "Create, rename, archive org units.",
  },
  {
    href: "/admin/presence",
    Icon: Activity,
    title: "Presence",
    body: "Live online/away/offline + status history.",
  },
];

export default function AdminSettingsPage() {
  const { user } = useAuth();
  if (user && user.role !== "admin") {
    return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;
  }
  return (
    <div className="max-w-4xl mx-auto px-6 py-8">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Admin settings</h1>
        <p className="text-sm text-text-tertiary mt-1">
          Setup screens that don't need daily attention. Day-to-day work lives in the main nav.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {CARDS.map(({ href, Icon, title, body }) => (
          <Link
            key={href}
            href={href}
            className="group bg-bg-surface border border-border-subtle rounded-lg p-5 hover:bg-bg-elevated transition-colors flex items-start gap-3"
          >
            <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent group-hover:text-text-accent">
              <Icon size={18} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-text-primary flex items-center justify-between gap-2">
                {title}
                <ChevronRight
                  size={14}
                  className="text-text-tertiary group-hover:text-text-primary transition-colors"
                />
              </div>
              <div className="text-xs text-text-tertiary mt-1">{body}</div>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
