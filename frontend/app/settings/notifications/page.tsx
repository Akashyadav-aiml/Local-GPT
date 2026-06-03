"use client";
import NotificationSettings from "@/components/NotificationSettings";
import { useAuth } from "@/components/AuthGate";

export default function NotificationSettingsPage() {
  const { user } = useAuth();
  if (!user) return null;
  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <NotificationSettings />
    </div>
  );
}
