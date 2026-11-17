"use client";
import { LoginForm } from "@/components/auth/LoginForm";

// Admin sign-in: admin accounts only (the backend refuses others with the
// generic "invalid credentials"). A signed-in user landing here is sent on by AuthGate.
export default function AdminLoginPage() {
  return <LoginForm adminOnly />;
}
