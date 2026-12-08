import type { AppDatabase } from "../db/client.js";
import { getDeliveryById, getNextFifoDeliveriesPerSubscription, getSubscriptionById, markDeliveryDead,
  markDeliveryRetry, markDeliverySucceeded, type WebhookDeliveryRow, type WebhookSubscriptionRow } from "../db/repositories/webhooks.js";

export const RETRY_BACKOFF_MS = [15_000, 60_000, 300_000, 900_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000] as const;
export const MAX_TRANSIENT_ATTEMPTS = 8;
export const MAX_CLIENT_ERROR_ATTEMPTS = 3;

export class WebhookWorker {
  private readonly appDb: AppDatabase;
  private timeoutMs: number;
  private pollIntervalMs: number;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private processing = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private nudgeTimer: ReturnType<typeof setImmediate> | undefined;
  private inFlightPromise: Promise<number> | null = null;
  constructor(options: { appDb: AppDatabase; timeoutMs?: number; pollIntervalMs?: number; fetcher?: typeof fetch; now?: () => number }) {
    this.appDb = options.appDb;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
  }
  updateOptions(options: { timeoutMs?: number; pollIntervalMs?: number }): void {
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs;
    if (options.pollIntervalMs !== undefined && options.pollIntervalMs !== this.pollIntervalMs) {
      this.pollIntervalMs = options.pollIntervalMs;
      if (this.timer && !this.stopped) {
        clearInterval(this.timer);
        this.timer = setInterval(() => { void this.processOnce().catch(console.error); }, this.pollIntervalMs);
        this.timer.unref();
      }
    }
  }
  processOnce(): Promise<number> {
    if (this.processing || this.stopped) return Promise.resolve(0);
    this.processing = true;
    this.inFlightPromise = (async () => {
      const db = this.appDb.db;
      const nowMs = this.now();
      const due = getNextFifoDeliveriesPerSubscription(db).flatMap(delivery => {
        const sub = getSubscriptionById(db, delivery.subscription_id);
        return delivery.next_retry_at <= nowMs && sub?.enabled === 1 ? [{ delivery, sub }] : [];
      });
      await Promise.allSettled(due.map(({ delivery, sub }) => this.deliver(delivery, sub)));
      return due.length;
    })().finally(() => { this.processing = false; this.inFlightPromise = null; });
    return this.inFlightPromise;
  }
  private async deliver(delivery: WebhookDeliveryRow, sub: WebhookSubscriptionRow): Promise<void> {
    const db = this.appDb.db;
    const attempts = delivery.attempts + 1;
    let errorText: string;
    let maxAttempts = MAX_TRANSIENT_ATTEMPTS;
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "bili-live-tracker/1.0" };
      if (sub.auth_token) headers.Authorization = `Bearer ${sub.auth_token}`;
      const response = await this.fetcher(sub.url, { method: "POST", headers, body: delivery.payload_json, signal: AbortSignal.timeout(this.timeoutMs) });
      if (response.ok) {
        if (getDeliveryById(db, delivery.id)?.status !== "cancelled")
          markDeliverySucceeded(db, delivery.id, attempts, new Date(this.now()).toISOString());
        return;
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)
        maxAttempts = MAX_CLIENT_ERROR_ATTEMPTS;
      let body = "";
      try { body = (await response.text()).slice(0, 200); } catch { /* response body unavailable */ }
      errorText = `HTTP ${response.status}${body ? `: ${body}` : ""}`;
    } catch (error) { errorText = error instanceof Error ? error.message : String(error); }
    if (getDeliveryById(db, delivery.id)?.status === "cancelled") return;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (attempts >= maxAttempts) markDeliveryDead(db, delivery.id, attempts, errorText, nowIso);
    else markDeliveryRetry(db, delivery.id, attempts, nowMs + RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)], errorText, nowIso);
  }
  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => { void this.processOnce().catch(console.error); }, this.pollIntervalMs);
    this.timer.unref();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.nudgeTimer) clearImmediate(this.nudgeTimer);
    this.nudgeTimer = undefined;
    if (this.inFlightPromise) await this.inFlightPromise;
  }
  nudge(): void {
    if (this.stopped || this.nudgeTimer) return;
    this.nudgeTimer = setImmediate(() => {
      this.nudgeTimer = undefined;
      if (!this.stopped) void this.processOnce().catch(console.error);
    });
    this.nudgeTimer.unref();
  }
}
