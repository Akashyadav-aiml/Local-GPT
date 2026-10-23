import { getJSON, postJSON } from "@/lib/api";

export type AiStyle = { id: string; label: string };
export type AiConfig = { improve: boolean; styles: AiStyle[] };
export type ImproveMode = "fix" | "professional";

const OFF: AiConfig = { improve: false, styles: [] };
let configPromise: Promise<AiConfig> | null = null;

// Whether the backend has an AI key, plus the professional styles in cycle
// order. Cached for the tab's lifetime; a failed check is not cached, so the
// next chat open retries.
export function aiConfig(): Promise<AiConfig> {
  if (!configPromise) {
    configPromise = getJSON<Partial<AiConfig>>("/api/ai/config", { noStore: true })
      .then((r) => ({
        improve: !!r.improve,
        styles: Array.isArray(r.styles) ? r.styles : [],
      }))
      .catch(() => {
        configPromise = null;
        return OFF;
      });
  }
  return configPromise;
}

// Suggestion only: returns rewritten text for the composer; never sends.
// `keep` holds strings the AI must return verbatim (tracked "@Name" mentions).
// `style` applies to the "professional" mode only.
export function improveDraft(text: string, keep: string[], mode: ImproveMode, style?: string) {
  return postJSON<{ text: string; changed: boolean; mode: ImproveMode; style: string | null }>(
    "/api/ai/improve",
    { text, keep, mode, style }
  );
}
