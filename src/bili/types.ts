export interface BatchStatusItem {
  uid: string; roomId: string; liveStatus: number; title: string; uname: string;
  faceUrl: string | null; coverUrl: string | null; area: string | null;
  parentArea: string | null; liveTimeMs: number | null; online: number | null;
  raw: Record<string, unknown>;
}
export interface RoomInfoDetail {
  uid: string; roomId: string; liveStatus: number; title: string; area: string | null;
  parentArea: string | null; coverUrl: string | null; liveTimeMs: number | null;
  online: number | null; watched: number | null; raw: Record<string, unknown>;
}
