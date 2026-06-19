/**
 * SERVER-ONLY repository for the singleton `settings` row.
 *
 * There is exactly one settings row (id 'singleton'). getSettings() lazily
 * upserts DEFAULT_SETTINGS when absent; updateSettings() patches only the
 * provided columns and bumps updated_at. (Theme is owned by next-themes and is
 * intentionally not stored here.)
 */

import { getDb } from "@/lib/db/client";
import { toSettings, type DbRow } from "@/lib/serialize";
import { DEFAULT_SETTINGS, type Settings } from "@/types";

const SINGLETON_ID = "singleton";

function selectRow(): DbRow | undefined {
  return getDb()
    .prepare("SELECT * FROM settings WHERE id = ?")
    .get(SINGLETON_ID) as DbRow | undefined;
}

/** Read the singleton settings, inserting DEFAULT_SETTINGS on first access. */
export function getSettings(): Settings {
  const existing = selectRow();
  if (existing) return toSettings(existing);

  const db = getDb();
  db.prepare(
    `INSERT INTO settings
       (id, temperature, top_p, max_tokens, selected_model, system_prompt, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    SINGLETON_ID,
    DEFAULT_SETTINGS.temperature,
    DEFAULT_SETTINGS.topP,
    DEFAULT_SETTINGS.maxTokens,
    DEFAULT_SETTINGS.selectedModel,
    DEFAULT_SETTINGS.systemPrompt,
    Date.now(),
  );

  const inserted = selectRow();
  return inserted ? toSettings(inserted) : { ...DEFAULT_SETTINGS };
}

/** Patch only the provided settings columns and return the full Settings. */
export function updateSettings(patch: Partial<Settings>): Settings {
  // Ensure the row exists before patching.
  getSettings();

  const db = getDb();
  const assignments: string[] = [];
  const values: Array<string | number> = [];

  if (patch.temperature !== undefined) {
    assignments.push("temperature = ?");
    values.push(patch.temperature);
  }
  if (patch.topP !== undefined) {
    assignments.push("top_p = ?");
    values.push(patch.topP);
  }
  if (patch.maxTokens !== undefined) {
    assignments.push("max_tokens = ?");
    values.push(patch.maxTokens);
  }
  if (patch.selectedModel !== undefined) {
    assignments.push("selected_model = ?");
    values.push(patch.selectedModel);
  }
  if (patch.systemPrompt !== undefined) {
    assignments.push("system_prompt = ?");
    values.push(patch.systemPrompt);
  }

  assignments.push("updated_at = ?");
  values.push(Date.now());

  db.prepare(
    `UPDATE settings SET ${assignments.join(", ")} WHERE id = ?`,
  ).run(...values, SINGLETON_ID);

  const updated = selectRow();
  return updated ? toSettings(updated) : { ...DEFAULT_SETTINGS };
}
