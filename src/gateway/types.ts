export type CookieState = "valid" | "expired" | "none" | "error";

export interface BiliAuthCredentials {
  SESSDATA: string;
  bili_jct: string;
  DedeUserID: string;
  buvid3: string;
  buvid4: string;
  refresh_token: string;
  updatedAt: string;
}

export interface VideoPageInfo {
  page: number;
  part: string;
  durationSec: number;
}

export interface BiliVideoCandidate {
  bvid: string;
  aid?: number;
  title: string;
  desc?: string;
  pic?: string;
  pubdate: number;
  durationSec: number;
  uploaderUid: string;
  uploaderName: string;
  sourceType: string;
}

export interface BiliVideoDetail {
  bvid: string;
  aid: number;
  title: string;
  desc: string;
  coverUrl: string;
  pubdate: number;
  durationSec: number;
  uploaderUid: string;
  uploaderName: string;
  views: number;
  like: number;
  coin: number;
  favorite: number;
  pages: VideoPageInfo[];
  tags: string[];
}

export interface BiliReplyItem {
  rpid: string;
  uid: string;
  uname: string;
  message: string;
  like: number;
  isTop: boolean;
}

export interface BiliCollectionItem {
  kind: "season" | "series";
  id: number;
  name: string;
  total: number;
}

export interface BiliAccountInfo {
  mid: number;
  uname: string;
}

export interface BiliGatewayStatus {
  cookieState: CookieState;
  globalCircuitOpen: boolean;
  replyCircuitOpen: boolean;
  cooldownRemainingSec: number;
  account?: BiliAccountInfo;
}

export interface BiliVideoAvailabilityItem {
  bvid: string;
  availability: "active" | "broken";
  checkedAt: string;
}

export type BiliVideoViewResult =
  | { status: "ok"; detail: BiliVideoDetail }
  | { status: "broken"; code: number; message: string };
