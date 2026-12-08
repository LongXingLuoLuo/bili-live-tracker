import nodemailer from "nodemailer";
import type { DatabaseSync } from "node:sqlite";
import {
  countAlertChannels,
  listEnabledAlertChannels,
  type AlertCategory,
  type AlertChannelRow,
  type OneBotAlertChannelConfig,
  type SmtpAlertChannelConfig,
  type WebhookAlertChannelConfig,
} from "../db/repositories/alerts.js";

export type { AlertCategory } from "../db/repositories/alerts.js";
export const ALERT_COOLDOWN_MS: Record<AlertCategory, number> = { cookie_expired: 86_400_000, risk_control: 10_800_000 };
export interface AlertSendResult {
  sent: boolean;
  skippedReason?: "not_configured" | "cooldown" | "error";
  error?: string;
}

export interface AlertNotifier {
  sendAlert(category: AlertCategory, subject: string, text: string): Promise<AlertSendResult>;
}

type Mail = { from: string; to: string; subject: string; text: string };
type Options = {
  host: string; port: number; secure: boolean; user: string; pass: string; from: string; to: string;
  cooldownMs?: Partial<Record<AlertCategory, number>>;
  transport?: { sendMail(opts: Mail): Promise<unknown> }; nowImpl?: () => number;
};
export class SmtpAlertNotifier implements AlertNotifier {
  private readonly transport: Options["transport"];
  private readonly lastSent = new Map<AlertCategory, number>();
  private readonly pending = new Set<AlertCategory>();
  private cooldownMs: Record<AlertCategory, number>;
  constructor(private readonly options: Options) {
    this.cooldownMs = { ...ALERT_COOLDOWN_MS, ...options.cooldownMs };
    this.transport = options.transport ?? (options.host && options.user && options.pass ? nodemailer.createTransport({ host: options.host, port: options.port, secure: options.secure, auth: { user: options.user, pass: options.pass } }) : undefined);
  }
  updateOptions(options: { cooldownMs?: Partial<Record<AlertCategory, number>> }): void {
    if (options.cooldownMs) this.cooldownMs = { ...this.cooldownMs, ...options.cooldownMs };
  }
  isConfigured(): boolean { return Boolean(this.transport); }
  async sendAlert(category: AlertCategory, subject: string, text: string): Promise<{ sent: boolean; skippedReason?: "not_configured" | "cooldown" | "error" }> {
    if (!this.transport) return { sent: false, skippedReason: "not_configured" };
    const now = (this.options.nowImpl ?? Date.now)();
    const last = this.lastSent.get(category);
    if (this.pending.has(category) || (last !== undefined && now - last < this.cooldownMs[category])) return { sent: false, skippedReason: "cooldown" };
    this.pending.add(category);
    try {
      await this.transport.sendMail({ from: this.options.from || this.options.user, to: this.options.to || this.options.user, subject, text });
      this.lastSent.set(category, now);
      return { sent: true };
    } catch (error) {
      console.warn("SMTP alert failed:", error);
      return { sent: false, skippedReason: "error" };
    } finally { this.pending.delete(category); }
  }
}

export interface MultiChannelAlertNotifierOptions {
  db: DatabaseSync;
  envSmtpFallback?: SmtpAlertNotifier;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cooldownMs?: Partial<Record<AlertCategory, number>>;
  messagePrefix?: string;
  nowImpl?: () => number;
  createSmtpTransport?: (config: SmtpAlertChannelConfig) => { sendMail(opts: Mail): Promise<unknown> };
}

function parseOptionalJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export class MultiChannelAlertNotifier implements AlertNotifier {
  private readonly lastSent = new Map<string, number>();
  private readonly pending = new Set<string>();
  private readonly now: () => number;
  private timeoutMs: number;
  private cooldownMs: Record<AlertCategory, number>;
  private messagePrefix: string;

  constructor(private readonly options: MultiChannelAlertNotifierOptions) {
    this.now = options.nowImpl ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.cooldownMs = { ...ALERT_COOLDOWN_MS, ...options.cooldownMs };
    this.messagePrefix = options.messagePrefix ?? "[bili-live-tracker]";
  }

  updateOptions(options: { timeoutMs?: number; cooldownMs?: Partial<Record<AlertCategory, number>>; messagePrefix?: string }): void {
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs;
    if (options.cooldownMs) {
      this.cooldownMs = { ...this.cooldownMs, ...options.cooldownMs };
      this.options.envSmtpFallback?.updateOptions({ cooldownMs: this.cooldownMs });
    }
    if (options.messagePrefix !== undefined) this.messagePrefix = options.messagePrefix;
  }

  getEnvFallbackStatus(): { configured: boolean; active: boolean } {
    const configured = Boolean(this.options.envSmtpFallback?.isConfigured());
    return { configured, active: configured && countAlertChannels(this.options.db) === 0 };
  }

  async sendAlert(category: AlertCategory, subject: string, text: string): Promise<AlertSendResult> {
    const { db, envSmtpFallback } = this.options;
    if (countAlertChannels(db) === 0) {
      return envSmtpFallback?.sendAlert(category, subject, text) ?? { sent: false, skippedReason: "not_configured" };
    }

    const channels = listEnabledAlertChannels(db).filter((channel) => {
      const categories = parseOptionalJson(channel.categories_json);
      return Array.isArray(categories) && categories.includes(category);
    });
    if (channels.length === 0) return { sent: false, skippedReason: "not_configured" };

    const now = this.now();
    const results = await Promise.all(channels.map(async (channel): Promise<AlertSendResult> => {
      const key = `${channel.id}:${channel.updated_at}:${category}`;
      const last = this.lastSent.get(key);
      if (this.pending.has(key) || (last !== undefined && now - last < this.cooldownMs[category])) {
        return { sent: false, skippedReason: "cooldown" };
      }
      this.pending.add(key);
      try {
        await this.sendToChannel(channel, category, subject, text, now);
        this.lastSent.set(key, this.now());
        return { sent: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { sent: false, skippedReason: "error", error: `${channel.id}: ${message}` };
      } finally {
        this.pending.delete(key);
      }
    }));

    if (results.some((result) => result.sent)) return { sent: true };
    const errors = results.filter((result) => result.skippedReason === "error");
    if (errors.length === 0) return { sent: false, skippedReason: "cooldown" };
    return { sent: false, skippedReason: "error", error: errors.map((result) => result.error).join("; ") };
  }

  async sendTest(channel: AlertChannelRow, options?: { subject?: string; text?: string }): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.sendToChannel(
        channel,
        "test",
        options?.subject ?? "Bili Live Tracker Test Alert",
        options?.text ?? "This is a test alert from bili-live-tracker.",
        this.now(),
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async sendToChannel(channel: AlertChannelRow, category: AlertCategory | "test", subject: string, text: string, now: number): Promise<void> {
    const config: unknown = JSON.parse(channel.config_json);
    if (channel.type === "smtp") {
      const cfg = config as SmtpAlertChannelConfig;
      const transport = this.options.createSmtpTransport?.(cfg) ?? nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: { user: cfg.user, pass: cfg.pass },
      });
      await transport.sendMail({ from: cfg.from || cfg.user, to: cfg.to || cfg.user, subject, text });
      return;
    }

    const message = `${this.messagePrefix}[${category}] ${subject}\n${text}`;
    if (channel.type === "onebot") {
      const cfg = config as OneBotAlertChannelConfig;
      const isPrivate = cfg.targetType === "private";
      const action = isPrivate ? "send_private_msg" : "send_group_msg";
      const targetField = isPrivate ? "user_id" : "group_id";
      const url = new URL(cfg.apiUrl);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/${action}`;
      const response = await this.postJson(url.href, cfg.accessToken, {
        [targetField]: Number(cfg.targetId),
        message,
      });
      const result = parseOptionalJson(await response.text()) as {
        status?: unknown; retcode?: unknown; message?: unknown; wording?: unknown;
      } | undefined;
      if (!result || typeof result !== "object" || Array.isArray(result)
          || (result.status !== "ok" && result.status !== "async") || result.retcode !== 0) {
        const details = [result?.message, result?.wording, typeof result?.retcode === "number" ? `retcode=${result.retcode}` : undefined]
          .filter((detail) => typeof detail === "string" && detail.length > 0)
          .join(", ");
        throw new Error(details ? `OneBot request failed: ${details}` : "OneBot request failed");
      }
      return;
    }

    const cfg = config as WebhookAlertChannelConfig;
    switch (cfg.format) {
      case "generic":
        await this.postJson(cfg.url, cfg.authToken, {
          service: "bili-live-tracker",
          event: "gateway_alert",
          category,
          subject,
          message: text,
          timestamp: new Date(now).toISOString(),
        });
        break;
      case "feishu":
        await this.postJson(cfg.url, cfg.authToken, { msg_type: "text", content: { text: message } });
        break;
      case "wecom":
      case "dingtalk":
        await this.postJson(cfg.url, cfg.authToken, { msgtype: "text", text: { content: message } });
        break;
      default:
        throw new Error("Unsupported alert webhook format");
    }
  }

  private async postJson(url: string, token: string | null | undefined, body: object): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await (this.options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }
}
