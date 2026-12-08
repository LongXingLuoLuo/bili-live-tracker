import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/client.js";
import { getChannelByUid, listEnabledChannels, updateChannel } from "../db/repositories/channels.js";
import { findActiveSessionsByUid, getSessionByLiveId, updateSession } from "../db/repositories/sessions.js";
import { getLatestSampleAtMs } from "../db/repositories/samples.js";
import { BilibiliClient, BiliApiError, BiliRateLimitError } from "../bili/client.js";
import { ensureLocalCover } from "../bili/covers.js";
import type { PollerStatus, PollSummary, RoomSnapshot, TrackerWebhookEvent } from "../types.js";
import { reconcileRoomSnapshot } from "./reconciler.js";

export class TrackerScheduler {
  private lastPollAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private consecutiveFailures = 0;
  private currentIntervalMs: number;
  private backoffUntilMs = 0;
  private backoffRevision = 0;
  private inFlight = false;
  private inFlightPromise: Promise<PollSummary> | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private now: () => number;
  private random: () => number;
  constructor(private options: { appDb: AppDatabase; config: AppConfig; biliClient: BilibiliClient; onEvents?: (events: TrackerWebhookEvent[]) => void; onAfterCommit?: () => void; now?: () => number; random?: () => number }) {
    this.currentIntervalMs = options.config.pollIntervalMs;
    this.now = options.now ?? Date.now; this.random = options.random ?? Math.random;
  }
  getStatus(): PollerStatus { return { lastPollAt: this.lastPollAt, lastSuccessAt: this.lastSuccessAt, consecutiveFailures: this.consecutiveFailures, currentIntervalMs: this.currentIntervalMs }; }
  updateConfig(partial: Partial<Pick<AppConfig, "pollIntervalMs" | "sampleIntervalMs" | "mergeWindowMs" | "offlineGraceMs" | "downloadCovers" | "biliHttpTimeoutMs">>): void {
    const prevPollIntervalMs = this.options.config.pollIntervalMs;
    this.options.config = { ...this.options.config, ...partial };
    if (partial.pollIntervalMs !== undefined && partial.pollIntervalMs !== prevPollIntervalMs) {
      if (this.consecutiveFailures === 0 && this.now() >= this.backoffUntilMs) {
        this.currentIntervalMs = partial.pollIntervalMs;
        if (this.running && this.timer) {
          clearTimeout(this.timer);
          this.scheduleNextPoll();
        }
      } else {
        this.currentIntervalMs = Math.max(this.currentIntervalMs, partial.pollIntervalMs);
      }
    }
  }
  requestBackoff(minIntervalMs = 300_000): void {
    const floorMs = Math.max(minIntervalMs, this.options.config.pollIntervalMs);
    this.backoffUntilMs = Math.max(this.backoffUntilMs, this.now() + floorMs);
    this.currentIntervalMs = Math.max(this.currentIntervalMs, floorMs);
    this.backoffRevision++;
    if (this.running && this.timer) {
      clearTimeout(this.timer);
      this.scheduleNextPoll();
    }
  }
  pollOnce(targetUid?: string): Promise<PollSummary> {
    if (this.inFlight) return Promise.resolve({ polledChannels: 0, results: [], errors: ["Poll already in progress"] });
    this.inFlight = true;
    const promise = this.runPoll(targetUid);
    this.inFlightPromise = promise;
    void promise.finally(() => { if (this.inFlightPromise === promise) this.inFlightPromise = null; }).catch(() => {});
    return promise;
  }
  private async runPoll(targetUid?: string): Promise<PollSummary> {
    const { appDb, config, biliClient } = this.options, db = appDb.db;
    const summary: PollSummary = { polledChannels: 0, results: [], errors: [] };
    const now = this.now(), backoffRevision = this.backoffRevision; this.lastPollAt = new Date(now).toISOString();
    try {
      const channel = targetUid ? getChannelByUid(db, targetUid) : undefined;
      const channels = targetUid ? (channel ? [channel] : []) : listEnabledChannels(db);
      summary.polledChannels = channels.length;
      const statuses = await biliClient.fetchStatusByUids(channels.map(c => c.uid));
      let stopDetails = false;
      for (const c of channels) {
        const item = statuses.get(c.uid);
        if (!item) { summary.errors.push(`Missing status for ${c.uid}`); continue; }
        try {
          const active = findActiveSessionsByUid(db, c.uid)[0];
          const latest = active ? getLatestSampleAtMs(db, active.live_id) : null;
          let snapshot: RoomSnapshot = { streamerUid: c.uid, roomId: item.roomId, liveStatus: item.liveStatus, title: item.title, area: item.area, parentArea: item.parentArea, coverUrl: item.coverUrl, liveTimeMs: item.liveTimeMs, online: item.online, watched: null, uname: item.uname, faceUrl: item.faceUrl };
          if (!stopDetails && item.liveStatus === 1 && (!active || item.liveTimeMs === null || latest === null || now - latest >= config.sampleIntervalMs)) {
            try {
              const detail = await biliClient.fetchRoomInfo(item.roomId);
              if (detail.uid && detail.uid !== c.uid) summary.errors.push(`Room ${item.roomId}: UID mismatch (${detail.uid} != ${c.uid})`);
              else snapshot = { ...snapshot, title: detail.title || snapshot.title, area: detail.area ?? snapshot.area, parentArea: detail.parentArea ?? snapshot.parentArea, coverUrl: detail.coverUrl ?? snapshot.coverUrl, liveTimeMs: detail.liveTimeMs ?? snapshot.liveTimeMs, online: detail.online ?? snapshot.online, watched: detail.watched };
            } catch (error) {
              summary.errors.push(`Room ${item.roomId}: ${String(error)}`);
              if (error instanceof BiliRateLimitError || (error instanceof BiliApiError && error.code !== undefined && error.code !== 0)) stopDetails = true;
            }
          }
          const result = appDb.transaction(() => {
            const fresh = getChannelByUid(db, c.uid);
            if (!fresh || (!targetUid && fresh.enabled !== 1)) return null;
            const nextUname = item.uname || fresh.uname;
            const nextFaceUrl = item.faceUrl ?? fresh.face_url;
            if (fresh.uname !== nextUname || fresh.face_url !== nextFaceUrl || fresh.room_id !== item.roomId) {
              updateChannel(db, c.uid, { uname: nextUname, face_url: nextFaceUrl, face_hash: fresh.face_url === nextFaceUrl ? fresh.face_hash : null, room_id: item.roomId, updated_at: new Date(now).toISOString() });
            }
            const reconciled = reconcileRoomSnapshot(appDb, snapshot, { nowMs: now, mergeWindowMs: config.mergeWindowMs, offlineGraceMs: config.offlineGraceMs, sampleIntervalMs: config.sampleIntervalMs });
            if (reconciled.events.length) this.options.onEvents?.(reconciled.events);
            return reconciled;
          });
          if (!result) continue;
          summary.results.push({ uid: c.uid, roomId: item.roomId, liveStatus: item.liveStatus, action: result.action, ...(result.liveId ? { liveId: result.liveId } : {}) });
          if (result.events.length) this.options.onAfterCommit?.();
          if (config.downloadCovers) {
            const coverOptions = { enabled: true, timeoutMs: config.biliHttpTimeoutMs };
            void ensureLocalCover(item.faceUrl, config.coversDir, coverOptions).then(hash => {
              if (hash && getChannelByUid(db, c.uid)?.face_url === item.faceUrl) updateChannel(db, c.uid, { face_hash: hash });
            }).catch(error => console.warn("Face backfill failed", error));
            if (result.liveId && snapshot.coverUrl) {
              const liveId = result.liveId, coverUrl = snapshot.coverUrl;
              void ensureLocalCover(coverUrl, config.coversDir, coverOptions).then(hash => {
                if (hash && getSessionByLiveId(db, liveId)?.cover_url === coverUrl) updateSession(db, liveId, { cover_hash: hash });
              }).catch(error => console.warn("Cover backfill failed", error));
            }
          }
        } catch (error) { summary.errors.push(`Channel ${c.uid}: ${String(error)}`); }
      }
    } catch (error) { summary.errors.push(String(error)); }
    finally {
      if (summary.errors.length) {
        this.consecutiveFailures++;
        const ladder = [config.pollIntervalMs, 90000, 180000, 300000, 600000];
        const nextIntervalMs = Math.max(config.pollIntervalMs, ladder[Math.min(this.consecutiveFailures, ladder.length - 1)]!);
        this.currentIntervalMs = backoffRevision === this.backoffRevision ? nextIntervalMs : Math.max(this.currentIntervalMs, nextIntervalMs);
      } else {
        this.consecutiveFailures = 0;
        if (this.now() >= this.backoffUntilMs && backoffRevision === this.backoffRevision) this.currentIntervalMs = config.pollIntervalMs;
        this.lastSuccessAt = new Date(this.now()).toISOString();
      }
      this.inFlight = false;
    }
    return summary;
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.runScheduledPoll();
  }
  private async runScheduledPoll(): Promise<void> {
    await this.pollOnce();
    if (this.running) this.scheduleNextPoll();
  }
  private scheduleNextPoll(): void {
    const jittered = this.currentIntervalMs * (0.9 + this.random() * 0.2);
    const remainingBackoff = Math.max(0, this.backoffUntilMs - this.now());
    this.timer = setTimeout(() => { this.timer = undefined; void this.runScheduledPoll(); }, Math.max(jittered, remainingBackoff));
  }
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.inFlightPromise) await this.inFlightPromise.catch(() => {});
  }
}
