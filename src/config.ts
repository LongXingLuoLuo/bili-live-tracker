import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export function loadDotEnvIfPresent(filePath = ".env"): void {
  if (!existsSync(filePath)) return;
  try { process.loadEnvFile(filePath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const positive = (fallback: number) => z.coerce.number().int().positive().default(fallback);
const booleanFlag = (fallback: boolean) =>
  z.string().default(String(fallback)).transform(value => value === "true" || value === "1");
const biliAuthFile = z.string().default("./data/bili-auth.json");
const trackerSchema = z.object({
  PORT: positive(8788).pipe(z.number().max(65535)),
  HOST: z.string().default("127.0.0.1"), DATA_DIR: z.string().default("./data"),
  DB_PATH: z.string().optional(), ADMIN_API_TOKEN: z.string().default(""),
  PUBLIC_API_KEY: z.string().default(""),
  DOWNLOAD_COVERS: booleanFlag(false),
  POLL_INTERVAL_MS: positive(45000), SAMPLE_INTERVAL_MS: positive(180000),
  MERGE_WINDOW_MS: positive(600000), OFFLINE_GRACE_MS: positive(300000),
  BILI_HTTP_TIMEOUT_MS: positive(8000), WEBHOOK_TIMEOUT_MS: positive(10000),
  WEBHOOK_POLL_INTERVAL_MS: positive(5000),
  BILI_AUTH_FILE: biliAuthFile,
});
const gatewaySchema = z.object({
  BILI_GATEWAY_TOKEN: z.string().default(""),
  BILI_AUTH_FILE: biliAuthFile,
  BILI_GATEWAY_MIN_DELAY_MS: positive(3000),
  BILI_GATEWAY_MAX_DELAY_MS: positive(5000),
  BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC: positive(1800),
  ALERT_SMTP_HOST: z.string().default(""),
  ALERT_SMTP_PORT: positive(465).pipe(z.number().max(65535)),
  ALERT_SMTP_SECURE: booleanFlag(true),
  ALERT_SMTP_USER: z.string().default(""),
  ALERT_SMTP_PASS: z.string().default(""),
  ALERT_SMTP_FROM: z.string().default(""),
  ALERT_SMTP_TO: z.string().default(""),
});
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const c = trackerSchema.parse(env);
  return { port: c.PORT, host: c.HOST, dataDir: c.DATA_DIR,
    dbPath: c.DB_PATH ?? path.join(c.DATA_DIR, "tracker.db"),
    coversDir: path.join(c.DATA_DIR, "covers"), adminApiToken: c.ADMIN_API_TOKEN,
    publicApiKey: c.PUBLIC_API_KEY, downloadCovers: c.DOWNLOAD_COVERS,
    pollIntervalMs: c.POLL_INTERVAL_MS, sampleIntervalMs: c.SAMPLE_INTERVAL_MS,
    mergeWindowMs: c.MERGE_WINDOW_MS, offlineGraceMs: c.OFFLINE_GRACE_MS,
    biliHttpTimeoutMs: c.BILI_HTTP_TIMEOUT_MS, webhookTimeoutMs: c.WEBHOOK_TIMEOUT_MS,
    webhookPollIntervalMs: c.WEBHOOK_POLL_INTERVAL_MS,
    biliAuthFile: c.BILI_AUTH_FILE,
  };
}
export type AppConfig = ReturnType<typeof loadConfig>;

export function isBiliGatewayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BILI_GATEWAY_ENABLED === "true" || env.BILI_GATEWAY_ENABLED === "1";
}

export function loadBiliGatewayConfig(env: NodeJS.ProcessEnv = process.env) {
  const c = gatewaySchema.parse(env);
  return {
    biliGatewayEnabled: isBiliGatewayEnabled(env),
    biliGatewayToken: c.BILI_GATEWAY_TOKEN,
    biliAuthFile: c.BILI_AUTH_FILE,
    biliGatewayMinDelayMs: c.BILI_GATEWAY_MIN_DELAY_MS,
    biliGatewayMaxDelayMs: c.BILI_GATEWAY_MAX_DELAY_MS,
    biliGatewayCircuitCooldownSec: c.BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC,
    alertSmtpHost: c.ALERT_SMTP_HOST,
    alertSmtpPort: c.ALERT_SMTP_PORT,
    alertSmtpSecure: c.ALERT_SMTP_SECURE,
    alertSmtpUser: c.ALERT_SMTP_USER,
    alertSmtpPass: c.ALERT_SMTP_PASS,
    alertSmtpFrom: c.ALERT_SMTP_FROM,
    alertSmtpTo: c.ALERT_SMTP_TO,
  };
}
