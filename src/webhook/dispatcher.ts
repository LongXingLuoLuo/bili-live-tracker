import type { AppDatabase } from "../db/client.js";
import { cancelPendingLiveUpdates, enqueueDelivery, listEnabledSubscriptionsForStreamer } from "../db/repositories/webhooks.js";
import type { TrackerWebhookEvent, WebhookFormat } from "../types.js";

export function formatWebhookPayload(format: WebhookFormat, event: TrackerWebhookEvent): Record<string, unknown> {
  if (format === "generic") return { ...event, service: "bili-live-tracker" };
  const text = `${event.event}: ${event.title} | ${event.parentArea ?? ""} / ${event.area ?? ""} | uid: ${event.streamerUid} | room: ${event.roomId ?? ""}`;
  if (format === "feishu") return { msg_type: "text", content: { text } };
  return { msgtype: "text", text: { content: text } };
}

export class WebhookDispatcher {
  private readonly appDb: AppDatabase;
  private readonly now: () => number;
  constructor(options: { appDb: AppDatabase; now?: () => number }) {
    this.appDb = options.appDb;
    this.now = options.now ?? Date.now;
  }
  dispatch(events: TrackerWebhookEvent[]): number {
    return this.appDb.transaction(() => {
      let count = 0;
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const db = this.appDb.db;
      for (const event of events) {
        for (const sub of listEnabledSubscriptionsForStreamer(db, event.streamerUid)) {
          let subscribed: unknown;
          try { subscribed = JSON.parse(sub.events_json); } catch { continue; }
          if (!Array.isArray(subscribed) || !subscribed.includes(event.event)) continue;
          if (event.event === "live_end") cancelPendingLiveUpdates(db, sub.id, event.liveId, nowIso);
          enqueueDelivery(db, { subscription_id: sub.id, event_type: event.event, live_id: event.liveId,
            payload_json: JSON.stringify(formatWebhookPayload(sub.format, event)), status: "pending",
            attempts: 0, next_retry_at: nowMs, last_error: null, created_at: nowIso, updated_at: nowIso });
          count++;
        }
      }
      return count;
    });
  }
}
