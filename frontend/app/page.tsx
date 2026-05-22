"use client";
import {
  Activity,
  MessageSquare,
  PlusCircle,
} from "lucide-react";
import { motion } from "framer-motion";
import { useAuth } from "@/components/AuthGate";
import { Card, CardBody } from "@/components/ui/Card";

export default function HomePage() {
  const { user } = useAuth();

  return (
    <div className="max-w-7xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8 space-y-6">
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25 }}
      >
        <div className="text-xs font-medium text-text-accent uppercase tracking-[0.18em] mb-1">
          {greeting()}
        </div>
        <h2 className="text-2xl md:text-3xl font-semibold text-text-primary tracking-tight">
          Welcome back, {user?.displayName || user?.username || "there"}
        </h2>
      </motion.div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <QuickAction
          icon={PlusCircle}
          title="Add an employee"
          description="Create a portal account and link an HR record."
          href="/employees/new"
        />
        <QuickAction
          icon={MessageSquare}
          title="Open WhatsApp"
          description="Open the messaging workspace."
          href="/whatsapp"
        />
        <QuickAction
          icon={Activity}
          title="View activity"
          description="Audit recent portal actions and presence."
          href={user?.role === "admin" ? "/admin/activity" : "/me"}
        />
      </div>
    </div>
  );
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

function QuickAction({
  icon: Icon,
  title,
  description,
  href,
  onClick,
}: {
  icon: typeof Activity;
  title: string;
  description: string;
  href?: string;
  onClick?: () => void;
}) {
  const inner = (
    <Card hover className="h-full">
      <CardBody className="pt-5">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-text-accent/10 text-text-accent flex items-center justify-center shrink-0">
            <Icon size={18} strokeWidth={2} />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-text-primary">{title}</div>
            <div className="text-xs text-text-tertiary mt-1">{description}</div>
          </div>
        </div>
      </CardBody>
    </Card>
  );
  if (href) {
    return (
      <a href={href} className="block focus:outline-none">
        {inner}
      </a>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className="block text-left w-full focus:outline-none"
    >
      {inner}
    </button>
  );
}
