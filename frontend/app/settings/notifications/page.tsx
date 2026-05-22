"use client";
import NotificationSettings from "@/components/NotificationSettings";
import { useAuth } from "@/components/AuthGate";

export default function NotificationSettingsPage() {
  const { user } = useAuth();
  if (!user) return null;
  return (
    <div className="max-w-2xl mx-auto px-6 py-8">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold text-text-primary tracking-tight">
          Notifications
        </h1>
        <p className="text-sm text-text-tertiary mt-1">
          Control how you&apos;re alerted when a customer messages the company
          WhatsApp. These preferences are saved to your account and apply on
          every device you sign in on.
        </p>
      </div>
      <NotificationSettings />
    </div>
  );
}
