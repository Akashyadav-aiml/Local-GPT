"use client";
import { LoginForm } from "@/components/auth/LoginForm";

// Everyone signs in here. Admins can also use /admin, which takes admin accounts only.
export default function LoginPage() {
  return <LoginForm />;
}
