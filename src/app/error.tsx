"use client";

import { useEffect } from "react";
import { AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";

/**
 * Root error boundary. Next.js renders this when a route segment throws during
 * render. It logs the error for debugging and offers a reset action that
 * re-attempts rendering the segment.
 */
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Surface the error in the console for local debugging.
    console.error(error);
  }, [error]);

  return (
    <div
      role="alert"
      className="flex h-dvh w-full flex-col items-center justify-center gap-6 bg-background p-6 text-center"
    >
      <div className="flex size-14 items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <AlertTriangle className="size-7" aria-hidden="true" />
      </div>

      <div className="flex max-w-md flex-col gap-2">
        <h1 className="text-lg font-semibold text-foreground">
          Something went wrong
        </h1>
        <p className="text-sm text-muted-foreground">
          {error.message || "An unexpected error occurred while loading the app."}
        </p>
        {error.digest ? (
          <p className="text-xs text-muted-foreground/70">
            Reference: {error.digest}
          </p>
        ) : null}
      </div>

      <Button type="button" onClick={reset}>
        Try again
      </Button>
    </div>
  );
}
