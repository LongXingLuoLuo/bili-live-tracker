import type { DatabaseSync } from "node:sqlite";

export type AlertChannelType = "smtp" | "onebot" | "webhook";
export type AlertCategory = "cookie_expired" | "risk_control";

export interface SmtpAlertChannelConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from?: string;
  to?: string;
}

export interface OneBotAlertChannelConfig {
  apiUrl: string;
  accessToken?: string | null;
  targetType: "private" | "group";
  targetId: string;
}

export interface WebhookAlertChannelConfig {
  url: string;
  authToken?: string | null;
  format: "generic" | "feishu" | "wecom" | "dingtalk";
}

export type AlertChannelConfig = SmtpAlertChannelConfig | OneBotAlertChannelConfig | WebhookAlertChannelConfig;

export interface AlertChannelRow {
  id: string;
  name: string;
  type: AlertChannelType;
  config_json: string;
  categories_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export function listAlertChannels(db: DatabaseSync): AlertChannelRow[] {
  return db.prepare("SELECT * FROM alert_channels ORDER BY id").all() as unknown as AlertChannelRow[];
}

export function listEnabledAlertChannels(db: DatabaseSync): AlertChannelRow[] {
  return db.prepare("SELECT * FROM alert_channels WHERE enabled=1 ORDER BY id").all() as unknown as AlertChannelRow[];
}

export function countAlertChannels(db: DatabaseSync): number {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM alert_channels").get()!.count);
}

export function getAlertChannelById(db: DatabaseSync, id: string): AlertChannelRow | undefined {
  return db.prepare("SELECT * FROM alert_channels WHERE id=?").get(id) as unknown as AlertChannelRow | undefined;
}

export function upsertAlertChannel(db: DatabaseSync, row: AlertChannelRow): void {
  db.prepare(`INSERT INTO alert_channels (id, name, type, config_json, categories_json, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type,
      config_json=excluded.config_json, categories_json=excluded.categories_json,
      enabled=excluded.enabled, updated_at=excluded.updated_at`)
    .run(row.id, row.name, row.type, row.config_json, row.categories_json, row.enabled, row.created_at, row.updated_at);
}

export function deleteAlertChannel(db: DatabaseSync, id: string): number {
  return Number(db.prepare("DELETE FROM alert_channels WHERE id=?").run(id).changes);
}
