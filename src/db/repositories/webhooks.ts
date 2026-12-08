import type { DatabaseSync } from "node:sqlite";
import type { WebhookDeliveryStatus, WebhookEventType, WebhookFormat } from "../../types.js";
export interface WebhookSubscriptionRow {
  id: string; name: string; streamer_uid: string | null; url: string; auth_token: string | null;
  format: WebhookFormat; events_json: string; enabled: number; created_at: string; updated_at: string;
}
export interface WebhookDeliveryRow {
  id: number; subscription_id: string; event_type: WebhookEventType; live_id: string; payload_json: string;
  status: WebhookDeliveryStatus; attempts: number; next_retry_at: number; last_error: string | null;
  created_at: string; updated_at: string;
}
export function listSubscriptions(db: DatabaseSync): WebhookSubscriptionRow[] {
  return db.prepare("SELECT * FROM webhook_subscriptions ORDER BY id").all() as unknown as WebhookSubscriptionRow[];
}
export function listEnabledSubscriptionsForStreamer(db: DatabaseSync, uid: string): WebhookSubscriptionRow[] {
  return db.prepare("SELECT * FROM webhook_subscriptions WHERE enabled=1 AND (streamer_uid IS NULL OR streamer_uid=?) ORDER BY id").all(uid) as unknown as WebhookSubscriptionRow[];
}
export function getSubscriptionById(db: DatabaseSync, id: string): WebhookSubscriptionRow | undefined {
  return db.prepare("SELECT * FROM webhook_subscriptions WHERE id=?").get(id) as unknown as WebhookSubscriptionRow | undefined;
}
export function upsertSubscription(db: DatabaseSync, row: WebhookSubscriptionRow): void {
  db.prepare(`INSERT INTO webhook_subscriptions (id,name,streamer_uid,url,auth_token,format,events_json,enabled,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,streamer_uid=excluded.streamer_uid,
    url=excluded.url,auth_token=excluded.auth_token,format=excluded.format,events_json=excluded.events_json,
    enabled=excluded.enabled,updated_at=excluded.updated_at`).run(row.id,row.name,row.streamer_uid,row.url,row.auth_token,row.format,row.events_json,row.enabled,row.created_at,row.updated_at);
}
export function deleteSubscription(db: DatabaseSync, id: string): number {
  return Number(db.prepare("DELETE FROM webhook_subscriptions WHERE id=?").run(id).changes);
}
export function enqueueDelivery(db: DatabaseSync, row: Omit<WebhookDeliveryRow, "id">): number {
  return Number(db.prepare(`INSERT INTO webhook_deliveries (subscription_id,event_type,live_id,payload_json,status,attempts,next_retry_at,last_error,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.subscription_id,row.event_type,row.live_id,row.payload_json,row.status,row.attempts,row.next_retry_at,row.last_error,row.created_at,row.updated_at).lastInsertRowid);
}
export function cancelPendingLiveUpdates(db: DatabaseSync, subscriptionId: string, liveId: string, nowIso: string): number {
  return Number(db.prepare("UPDATE webhook_deliveries SET status='cancelled',updated_at=? WHERE subscription_id=? AND live_id=? AND event_type='live_update' AND status IN ('pending','retrying')").run(nowIso,subscriptionId,liveId).changes);
}
export function getNextFifoDeliveriesPerSubscription(db: DatabaseSync): WebhookDeliveryRow[] {
  return db.prepare(`SELECT * FROM webhook_deliveries WHERE id IN
    (SELECT MIN(id) FROM webhook_deliveries WHERE status IN ('pending','retrying') GROUP BY subscription_id)
    ORDER BY id ASC`).all() as unknown as WebhookDeliveryRow[];
}
export function markDeliverySucceeded(db: DatabaseSync, id: number, attempts: number, nowIso: string): void {
  db.prepare("UPDATE webhook_deliveries SET status='succeeded',attempts=?,last_error=NULL,updated_at=? WHERE id=? AND status IN ('pending','retrying') AND attempts=?").run(attempts,nowIso,id,attempts - 1);
}
export function markDeliveryRetry(db: DatabaseSync, id: number, attempts: number, nextRetryAt: number, error: string, nowIso: string): void {
  db.prepare("UPDATE webhook_deliveries SET status='retrying',attempts=?,next_retry_at=?,last_error=?,updated_at=? WHERE id=? AND status IN ('pending','retrying') AND attempts=?").run(attempts,nextRetryAt,error,nowIso,id,attempts - 1);
}
export function markDeliveryDead(db: DatabaseSync, id: number, attempts: number, error: string, nowIso: string): void {
  db.prepare("UPDATE webhook_deliveries SET status='dead',attempts=?,last_error=?,updated_at=? WHERE id=? AND status IN ('pending','retrying') AND attempts=?").run(attempts,error,nowIso,id,attempts - 1);
}
export function resetDeliveryForRetry(db: DatabaseSync, id: number, nowMs: number, nowIso: string): number {
  return Number(db.prepare(`UPDATE webhook_deliveries SET status='pending',attempts=0,next_retry_at=?,last_error=NULL,updated_at=?
    WHERE id=? AND status IN ('dead','retrying') AND (event_type != 'live_update' OR NOT EXISTS (
      SELECT 1 FROM webhook_deliveries AS newer
      WHERE newer.subscription_id=webhook_deliveries.subscription_id AND newer.live_id=webhook_deliveries.live_id
        AND newer.id > webhook_deliveries.id AND newer.event_type='live_end' AND newer.status != 'cancelled'
    ))`).run(nowMs,nowIso,id).changes);
}
export function getDeliveryById(db: DatabaseSync, id: number): WebhookDeliveryRow | undefined {
  return db.prepare("SELECT * FROM webhook_deliveries WHERE id=?").get(id) as unknown as WebhookDeliveryRow | undefined;
}
export interface DeliveryStats { pendingDeliveries: number; deadLetterDeliveries: number }
export function getDeliveryStats(db: DatabaseSync): DeliveryStats {
  return db.prepare("SELECT COUNT(*) FILTER (WHERE status IN ('pending','retrying')) AS pendingDeliveries, COUNT(*) FILTER (WHERE status='dead') AS deadLetterDeliveries FROM webhook_deliveries").get() as unknown as DeliveryStats;
}
export function getDeliveryStatsBySubscription(db: DatabaseSync): Array<DeliveryStats & { subscriptionId: string }> {
  return db.prepare("SELECT subscription_id AS subscriptionId, COUNT(*) FILTER (WHERE status IN ('pending','retrying')) AS pendingDeliveries, COUNT(*) FILTER (WHERE status='dead') AS deadLetterDeliveries FROM webhook_deliveries GROUP BY subscription_id ORDER BY subscription_id").all() as unknown as Array<DeliveryStats & { subscriptionId: string }>;
}
