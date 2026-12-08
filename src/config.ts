import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BILI_USER_AGENT } from "./gateway/auth.js";

export function loadDotEnvIfPresent(filePath = process.env.ENV_FILE || ".env"): void {
  if (!existsSync(filePath)) return;
  try { process.loadEnvFile(filePath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function resolveSecretValue(directValue: string, filePath?: string): string {
  if (directValue) return directValue;
  const trimmedPath = filePath?.trim();
  if (!trimmedPath) return "";
  return readFileSync(trimmedPath, "utf8").trim();
}

function resolveDefaultAuthFile(dataDir: string, explicitAuthFile?: string): string {
  if (explicitAuthFile && explicitAuthFile.trim()) return explicitAuthFile;
  return dataDir === "./data" ? "./data/bili-auth.json" : path.join(dataDir, "bili-auth.json");
}

const positive = (fallback: number) => z.coerce.number().int().positive().default(fallback);
const nonNegative = (fallback: number) => z.coerce.number().int().min(0).default(fallback);
const booleanFlag = (fallback: boolean) =>
  z.string().default(String(fallback)).transform(value => value === "true" || value === "1");
const optionalPath = z.string().optional().transform(v => v?.trim() || undefined);

const trackerSchema = z.object({
  PORT: positive(8788).pipe(z.number().max(65535)),
  HOST: z.string().default("127.0.0.1"), DATA_DIR: z.string().default("./data"),
  DB_PATH: optionalPath, COVERS_DIR: optionalPath,
  ADMIN_API_TOKEN: z.string().default(""), ADMIN_API_TOKEN_FILE: optionalPath,
  PUBLIC_API_KEY: z.string().default(""), PUBLIC_API_KEY_FILE: optionalPath,
  DOWNLOAD_COVERS: booleanFlag(false),
  POLL_INTERVAL_MS: positive(45000), SAMPLE_INTERVAL_MS: positive(180000),
  MERGE_WINDOW_MS: positive(600000), OFFLINE_GRACE_MS: positive(300000),
  BILI_HTTP_TIMEOUT_MS: positive(8000), BILI_BATCH_DELAY_MS: nonNegative(500),
  BILI_USER_AGENT: z.string().trim().min(1).default(BILI_USER_AGENT),
  WEBHOOK_TIMEOUT_MS: positive(10000), WEBHOOK_POLL_INTERVAL_MS: positive(5000),
  BILI_AUTH_FILE: optionalPath,
});

const gatewaySchema = z.object({
  DATA_DIR: z.string().default("./data"),
  BILI_GATEWAY_TOKEN: z.string().default(""), BILI_GATEWAY_TOKEN_FILE: optionalPath,
  BILI_AUTH_FILE: optionalPath,
  BILI_GATEWAY_MIN_DELAY_MS: nonNegative(3000),
  BILI_GATEWAY_MAX_DELAY_MS: nonNegative(5000),
  BILI_GATEWAY_TIMEOUT_MS: positive(15000),
  BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC: positive(1800),
  BILI_USER_AGENT: z.string().trim().min(1).default(BILI_USER_AGENT),
  ALERT_HTTP_TIMEOUT_MS: positive(10000),
  ALERT_COOKIE_EXPIRED_COOLDOWN_MS: nonNegative(86_400_000),
  ALERT_RISK_CONTROL_COOLDOWN_MS: nonNegative(10_800_000),
  ALERT_MESSAGE_PREFIX: z.string().default("[bili-live-tracker]"),
  ALERT_SMTP_HOST: z.string().default(""),
  ALERT_SMTP_PORT: positive(465).pipe(z.number().max(65535)),
  ALERT_SMTP_SECURE: booleanFlag(true),
  ALERT_SMTP_USER: z.string().default(""),
  ALERT_SMTP_PASS: z.string().default(""), ALERT_SMTP_PASS_FILE: optionalPath,
  ALERT_SMTP_FROM: z.string().default(""),
  ALERT_SMTP_TO: z.string().default(""),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const c = trackerSchema.parse(env);
  return {
    port: c.PORT, host: c.HOST, dataDir: c.DATA_DIR,
    dbPath: c.DB_PATH ?? path.join(c.DATA_DIR, "tracker.db"),
    coversDir: c.COVERS_DIR ?? path.join(c.DATA_DIR, "covers"),
    adminApiToken: resolveSecretValue(c.ADMIN_API_TOKEN, c.ADMIN_API_TOKEN_FILE),
    publicApiKey: resolveSecretValue(c.PUBLIC_API_KEY, c.PUBLIC_API_KEY_FILE),
    downloadCovers: c.DOWNLOAD_COVERS,
    pollIntervalMs: c.POLL_INTERVAL_MS, sampleIntervalMs: c.SAMPLE_INTERVAL_MS,
    mergeWindowMs: c.MERGE_WINDOW_MS, offlineGraceMs: c.OFFLINE_GRACE_MS,
    biliHttpTimeoutMs: c.BILI_HTTP_TIMEOUT_MS, biliBatchDelayMs: c.BILI_BATCH_DELAY_MS,
    biliUserAgent: c.BILI_USER_AGENT,
    webhookTimeoutMs: c.WEBHOOK_TIMEOUT_MS, webhookPollIntervalMs: c.WEBHOOK_POLL_INTERVAL_MS,
    biliAuthFile: resolveDefaultAuthFile(c.DATA_DIR, c.BILI_AUTH_FILE),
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
    biliGatewayToken: resolveSecretValue(c.BILI_GATEWAY_TOKEN, c.BILI_GATEWAY_TOKEN_FILE),
    biliAuthFile: resolveDefaultAuthFile(c.DATA_DIR, c.BILI_AUTH_FILE),
    biliGatewayMinDelayMs: c.BILI_GATEWAY_MIN_DELAY_MS,
    biliGatewayMaxDelayMs: c.BILI_GATEWAY_MAX_DELAY_MS,
    biliGatewayTimeoutMs: c.BILI_GATEWAY_TIMEOUT_MS,
    biliGatewayCircuitCooldownSec: c.BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC,
    biliUserAgent: c.BILI_USER_AGENT,
    alertHttpTimeoutMs: c.ALERT_HTTP_TIMEOUT_MS,
    alertCookieExpiredCooldownMs: c.ALERT_COOKIE_EXPIRED_COOLDOWN_MS,
    alertRiskControlCooldownMs: c.ALERT_RISK_CONTROL_COOLDOWN_MS,
    alertMessagePrefix: c.ALERT_MESSAGE_PREFIX,
    alertSmtpHost: c.ALERT_SMTP_HOST,
    alertSmtpPort: c.ALERT_SMTP_PORT,
    alertSmtpSecure: c.ALERT_SMTP_SECURE,
    alertSmtpUser: c.ALERT_SMTP_USER,
    alertSmtpPass: resolveSecretValue(c.ALERT_SMTP_PASS, c.ALERT_SMTP_PASS_FILE),
    alertSmtpFrom: c.ALERT_SMTP_FROM,
    alertSmtpTo: c.ALERT_SMTP_TO,
  };
}
export type BiliGatewayConfig = ReturnType<typeof loadBiliGatewayConfig>;
