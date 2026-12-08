export type TitleHistoryEntry = { title: string; area: string | null; parentArea?: string | null; at: number };
export type SessionSource = "danmakus" | "bili_poll" | "manual";
export type WebhookEventType = "live_start" | "live_update" | "live_end";
export type WebhookFormat = "generic" | "feishu" | "wecom" | "dingtalk";
export type WebhookDeliveryStatus = "pending" | "retrying" | "succeeded" | "cancelled" | "dead";
export interface RoomSnapshot {
  liveStatus: number; streamerUid: string; roomId: string; title: string;
  area: string | null; parentArea: string | null; coverUrl: string | null;
  liveTimeMs: number | null; online: number | null; watched: number | null;
  uname?: string; faceUrl?: string | null; source?: SessionSource;
}
export interface TrackerWebhookEvent {
  event: WebhookEventType; eventMs: number; liveId: string; streamerUid: string;
  roomId: string | null; title: string; area: string | null; parentArea: string | null;
  coverUrl: string | null; startMs: number; stopMs: number | null;
}
export interface PollerStatus { lastPollAt: string | null; lastSuccessAt: string | null; consecutiveFailures: number; currentIntervalMs: number }
export interface PollResultItem { uid: string; roomId: string; liveStatus: number; action: string; liveId?: string }
export interface PollSummary { polledChannels: number; results: PollResultItem[]; errors: string[] }
export interface ImportSummary { imported: number; updated: number; skipped: number; coversCopied: number; channelUid: string | null }
export interface LiveSessionDto {
  liveId: string; streamerUid: string; roomId: string | null; title: string; streamDate: string;
  startTime: string; durationSec: number | null; startMs: number; stopMs: number | null;
  existingStreamId: null; source: SessionSource; parentArea: string | null; area: string | null;
  coverUrl: string | null; localCoverPath: string | null; peakOnline: number | null;
  watchCount: number | null; titleHistory: TitleHistoryEntry[];
}
