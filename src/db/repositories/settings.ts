import type { DatabaseSync } from "node:sqlite";

export interface AppSettingRow {
  key: string;
  value_json: string;
  updated_at: string;
}

export function listAppSettings(db: DatabaseSync): AppSettingRow[] {
  return db.prepare("SELECT key, value_json, updated_at FROM app_settings ORDER BY key ASC").all() as unknown as AppSettingRow[];
}

export function upsertAppSetting(db: DatabaseSync, key: string, valueJson: string, updatedAt: string): void {
  db.prepare(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
  ).run(key, valueJson, updatedAt);
}

export function deleteAppSetting(db: DatabaseSync, key: string): boolean {
  return Number(db.prepare("DELETE FROM app_settings WHERE key = ?").run(key).changes) > 0;
}

export function deleteAllAppSettings(db: DatabaseSync): number {
  return Number(db.prepare("DELETE FROM app_settings").run().changes);
}
