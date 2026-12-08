import nodemailer from "nodemailer";

export type AlertCategory = "cookie_expired" | "risk_control";
export const ALERT_COOLDOWN_MS: Record<AlertCategory, number> = { cookie_expired: 86_400_000, risk_control: 10_800_000 };
type Mail = { from: string; to: string; subject: string; text: string };
type Options = { host: string; port: number; secure: boolean; user: string; pass: string; from: string; to: string; transport?: { sendMail(opts: Mail): Promise<unknown> }; nowImpl?: () => number };
export class SmtpAlertNotifier {
  private readonly transport: Options["transport"];
  private readonly lastSent = new Map<AlertCategory, number>();
  private readonly pending = new Set<AlertCategory>();
  constructor(private readonly options: Options) {
    this.transport = options.transport ?? (options.host && options.user && options.pass ? nodemailer.createTransport({ host: options.host, port: options.port, secure: options.secure, auth: { user: options.user, pass: options.pass } }) : undefined);
  }
  isConfigured(): boolean { return Boolean(this.transport); }
  async sendAlert(category: AlertCategory, subject: string, text: string): Promise<{ sent: boolean; skippedReason?: "not_configured" | "cooldown" | "error" }> {
    if (!this.transport) return { sent: false, skippedReason: "not_configured" };
    const now = (this.options.nowImpl ?? Date.now)();
    const last = this.lastSent.get(category);
    if (this.pending.has(category) || (last !== undefined && now - last < ALERT_COOLDOWN_MS[category])) return { sent: false, skippedReason: "cooldown" };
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
