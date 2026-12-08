import { loadBiliAuth } from "./auth.js";
import { BiliGatewayClient, BiliRiskControlError } from "./biliClient.js";
import type { AlertCategory, AlertNotifier } from "./notifier.js";
import type {
  BiliAccountInfo,
  BiliAuthCredentials,
  BiliCollectionItem,
  BiliGatewayStatus,
  BiliVideoAvailabilityItem,
  BiliVideoCandidate,
  BiliVideoViewResult,
  CookieState,
} from "./types.js";

type Options = {
  authFile?: string;
  credentials?: BiliAuthCredentials | null;
  client?: BiliGatewayClient;
  notifier?: AlertNotifier;
  minDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  circuitCooldownSec?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  randomImpl?: () => number;
  nowImpl?: () => number;
};

type VideoDetailOptions = {
  includeTags: boolean;
  includeReplies: boolean;
  replyPageSize: number;
};

type VideoDetailResult = BiliVideoViewResult | (
  Extract<BiliVideoViewResult, { status: "ok" }> & {
    replies: Awaited<ReturnType<BiliGatewayClient["getReplyMain"]>>;
    replyCircuitOpen: boolean;
  }
);

export class BiliGatewayService {
  private readonly client: BiliGatewayClient;
  private readonly now: () => number;
  private cookieState: CookieState = "none";
  private account?: BiliAccountInfo;
  private fileState?: CookieState;
  private session?: string;

  constructor(private readonly options: Options = {}) {
    const { authFile, credentials } = options;
    const dynamicAuth = authFile && credentials === undefined;
    if (dynamicAuth) this.readCredentials(authFile);
    else if (credentials?.SESSDATA?.trim()) this.cookieState = "valid";

    this.now = options.nowImpl ?? Date.now;
    this.client = options.client ?? new BiliGatewayClient({
      credentials,
      getCredentials: dynamicAuth ? () => this.readCredentials(authFile) : undefined,
      minDelayMs: options.minDelayMs,
      maxDelayMs: options.maxDelayMs,
      timeoutMs: options.timeoutMs,
      circuitCooldownSec: options.circuitCooldownSec,
      userAgent: options.userAgent,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
      randomImpl: options.randomImpl,
      nowImpl: options.nowImpl,
      onRiskControl: error => this.sendAlert("risk_control", "Bilibili risk control", error.message),
    });
  }

  private readCredentials(authFile: string): BiliAuthCredentials | null {
    let credentials: BiliAuthCredentials | null = null;
    let state: CookieState = "none";
    try {
      const loaded = loadBiliAuth(authFile);
      if (typeof loaded?.SESSDATA === "string" && loaded.SESSDATA.trim()) {
        credentials = loaded;
        state = "valid";
      }
    } catch {
      state = "error";
    }

    const session = credentials?.SESSDATA;
    if (state !== this.fileState || session !== this.session) {
      this.fileState = state;
      this.session = session;
      this.cookieState = state;
      this.account = undefined;
    }
    return credentials;
  }

  private sendAlert(category: AlertCategory, subject: string, message: string): void {
    const notifier = this.options.notifier;
    if (notifier) void Promise.resolve().then(() => notifier.sendAlert(category, subject, message)).catch(() => {});
  }

  getCachedCookieState(): CookieState {
    return this.cookieState;
  }

  getCooldownRemainingSec(): number {
    return this.client.getCooldownRemainingSec();
  }

  updateOptions(options: { minDelayMs?: number; maxDelayMs?: number; timeoutMs?: number; circuitCooldownSec?: number; userAgent?: string }): void {
    this.client.updateOptions(options);
  }

  async getStatus(options: { refreshAuth?: boolean } = {}): Promise<BiliGatewayStatus> {
    const { authFile, credentials } = this.options;
    if (authFile && credentials === undefined) this.readCredentials(authFile);

    if (options.refreshAuth) {
      const result = await this.client.checkAuth();
      this.cookieState = result.state === "none" && this.fileState === "error" ? "error" : result.state;
      this.account = result.state === "valid" && typeof result.mid === "number" && typeof result.uname === "string"
        ? { mid: result.mid, uname: result.uname }
        : undefined;
      if (result.state === "expired") {
        this.sendAlert("cookie_expired", "Bilibili cookie expired", result.message ?? "Login expired");
      }
    }

    const cooldownRemainingSec = this.getCooldownRemainingSec();
    return {
      cookieState: this.cookieState,
      globalCircuitOpen: cooldownRemainingSec > 0,
      replyCircuitOpen: this.client.isReplyCircuitTripped(),
      cooldownRemainingSec,
      ...(this.account ? { account: this.account } : {}),
    };
  }

  getUpCollections(uid: string, page: number, pageSize: number): Promise<BiliCollectionItem[]> {
    return this.client.getSeasonsSeriesList(uid, page, pageSize);
  }

  getUpCollectionVideos(uid: string, kind: "season" | "series", id: number, page: number, pageSize: number): Promise<BiliVideoCandidate[]> {
    return kind === "season"
      ? this.client.getSeasonArchivesList(uid, id, page, pageSize)
      : this.client.getSeriesArchives(uid, id, page, pageSize);
  }

  getUpVideos(uid: string, page: number, pageSize: number): Promise<BiliVideoCandidate[]> {
    return this.client.searchSpaceArchives(uid, page, pageSize);
  }

  searchVideos(keyword: string, page: number, order: "pubdate" | "totalrank" | "click"): Promise<BiliVideoCandidate[]> {
    return this.client.searchVideos(keyword, page, order);
  }

  async getVideoDetail(bvid: string, options: VideoDetailOptions): Promise<VideoDetailResult> {
    const view = await this.client.getVideoView(bvid, { includeTags: options.includeTags });
    if (view.status === "broken" || !options.includeReplies) return view;
    if (this.client.isReplyCircuitTripped()) return { ...view, replies: null, replyCircuitOpen: true };

    let replies = null;
    try {
      replies = await this.client.getReplyMain(view.detail.aid, options.replyPageSize);
    } catch (error) {
      if (error instanceof BiliRiskControlError) throw error;
    }
    return { ...view, replies, replyCircuitOpen: this.client.isReplyCircuitTripped() };
  }

  async checkVideosAvailability(bvids: string[]): Promise<{ items: BiliVideoAvailabilityItem[]; riskControlTriggered: boolean }> {
    if (this.client.isGlobalCircuitTripped()) throw new BiliRiskControlError("/x/web-interface/view");

    const items: BiliVideoAvailabilityItem[] = [];
    let lastError: unknown;
    for (const bvid of new Set(bvids)) {
      try {
        const view = await this.client.getVideoView(bvid, { includeTags: false });
        items.push({
          bvid,
          availability: view.status === "ok" ? "active" : "broken",
          checkedAt: new Date(this.now()).toISOString(),
        });
      } catch (error) {
        if (error instanceof BiliRiskControlError) return { items, riskControlTriggered: true };
        lastError = error;
      }
    }
    if (items.length === 0 && lastError) throw lastError;
    return { items, riskControlTriggered: false };
  }
}
