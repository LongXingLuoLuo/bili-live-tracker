import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { checkBiliAuth, generateQrLogin, loadBiliAuth, pollQrLogin, saveBiliAuth } from "./auth.js";
import type { BiliAuthCredentials, CookieState } from "./types.js";

export interface QrLoginSessionInfo {
  sessionId: string;
  url: string;
  qrDataUrl: string;
  qrSvg: string;
  expiresAt: string;
  expiresInSec: number;
}

export type QrLoginPollResult =
  | { status: "waiting" | "scanned"; message: string; expiresAt: string; expiresInSec: number }
  | { status: "expired"; message: string }
  | { status: "confirmed"; uname?: string; mid?: number; updatedAt: string };

export interface BiliAuthStatusInfo {
  state: CookieState;
  uname?: string;
  mid?: number;
  updatedAt?: string;
  message?: string;
}

export class QrSessionNotFoundError extends Error {
  constructor() {
    super("QR login session not found");
  }
}

export class QrAuthVerificationError extends Error {
  constructor(message: string) {
    super(message);
  }
}

interface StoredQrSession {
  qrcodeKey: string;
  expiresAtMs: number;
  inFlight?: Promise<QrLoginPollResult>;
}

export interface BiliQrLoginManagerOptions {
  authFile: string;
  sessionTtlMs?: number;
  maxSessions?: number;
  timeoutMs?: number;
  nowImpl?: () => number;
  generateQrImpl?: (timeoutMs: number) => Promise<{ url: string; qrcodeKey: string }>;
  pollQrImpl?: (qrcodeKey: string, timeoutMs: number) => ReturnType<typeof pollQrLogin>;
  checkAuthImpl?: (creds: BiliAuthCredentials | null, timeoutMs: number) => ReturnType<typeof checkBiliAuth>;
  loadAuthImpl?: (filePath: string) => BiliAuthCredentials | null;
  saveAuthImpl?: (filePath: string, creds: BiliAuthCredentials) => void;
  onAuthSaved?: () => void | Promise<void>;
}

export class BiliQrLoginManager {
  private readonly sessions = new Map<string, StoredQrSession>();
  private readonly sessionTtlMs: number;
  private readonly maxSessions: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly generateQrImpl: (timeoutMs: number) => Promise<{ url: string; qrcodeKey: string }>;
  private readonly pollQrImpl: (qrcodeKey: string, timeoutMs: number) => ReturnType<typeof pollQrLogin>;
  private readonly checkAuthImpl: (creds: BiliAuthCredentials | null, timeoutMs: number) => ReturnType<typeof checkBiliAuth>;
  private readonly loadAuthImpl: (filePath: string) => BiliAuthCredentials | null;
  private readonly saveAuthImpl: (filePath: string, creds: BiliAuthCredentials) => void;
  private readonly onAuthSaved?: () => void | Promise<void>;

  constructor(private readonly options: BiliQrLoginManagerOptions) {
    this.sessionTtlMs = options.sessionTtlMs ?? 180_000;
    this.maxSessions = options.maxSessions ?? 20;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.nowImpl ?? Date.now;
    this.generateQrImpl = options.generateQrImpl ?? ((timeoutMs) => generateQrLogin(fetch, timeoutMs));
    this.pollQrImpl = options.pollQrImpl ?? ((qrcodeKey, timeoutMs) => pollQrLogin(qrcodeKey, fetch, timeoutMs));
    this.checkAuthImpl = options.checkAuthImpl ?? ((creds, timeoutMs) => checkBiliAuth(creds, fetch, timeoutMs));
    this.loadAuthImpl = options.loadAuthImpl ?? loadBiliAuth;
    this.saveAuthImpl = options.saveAuthImpl ?? saveBiliAuth;
    this.onAuthSaved = options.onAuthSaved;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAtMs <= now && !session.inFlight) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  async getAuthStatus(): Promise<BiliAuthStatusInfo> {
    let creds: BiliAuthCredentials | null;
    try {
      creds = this.loadAuthImpl(this.options.authFile);
    } catch (error) {
      return { state: "error", message: error instanceof Error ? error.message : String(error) };
    }
    const result = await this.checkAuthImpl(creds, this.timeoutMs);
    return {
      state: result.state,
      ...(result.uname ? { uname: result.uname } : {}),
      ...(result.mid !== undefined ? { mid: result.mid } : {}),
      ...(creds?.updatedAt ? { updatedAt: creds.updatedAt } : {}),
      ...(result.message ? { message: result.message } : {}),
    };
  }

  async generate(): Promise<QrLoginSessionInfo> {
    this.pruneExpired();
    const { url, qrcodeKey } = await this.generateQrImpl(this.timeoutMs);
    const [qrDataUrl, qrSvg] = await Promise.all([
      QRCode.toDataURL(url, { margin: 2, width: 280 }),
      QRCode.toString(url, { type: "svg", margin: 2 }),
    ]);
    const now = this.now();
    const expiresAtMs = now + this.sessionTtlMs;
    const sessionId = randomUUID();
    this.sessions.set(sessionId, { qrcodeKey, expiresAtMs });
    return {
      sessionId,
      url,
      qrDataUrl,
      qrSvg,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresInSec: Math.max(0, Math.ceil((expiresAtMs - now) / 1000)),
    };
  }

  async poll(sessionId: string): Promise<QrLoginPollResult> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new QrSessionNotFoundError();
    if (session.inFlight) return session.inFlight;

    const now = this.now();
    if (session.expiresAtMs <= now) {
      this.sessions.delete(sessionId);
      return { status: "expired", message: "QR code expired" };
    }

    const task = this.executePoll(sessionId, session);
    session.inFlight = task;
    try {
      return await task;
    } finally {
      if (session.inFlight === task) session.inFlight = undefined;
    }
  }

  private async executePoll(sessionId: string, session: StoredQrSession): Promise<QrLoginPollResult> {
    const result = await this.pollQrImpl(session.qrcodeKey, this.timeoutMs);
    if (result.status === "waiting" || result.status === "scanned") {
      const remainingSec = Math.max(0, Math.ceil((session.expiresAtMs - this.now()) / 1000));
      return {
        status: result.status,
        message: result.message,
        expiresAt: new Date(session.expiresAtMs).toISOString(),
        expiresInSec: remainingSec,
      };
    }

    this.sessions.delete(sessionId);
    if (result.status !== "confirmed") {
      return { status: "expired", message: result.message || "QR code expired" };
    }

    if (!result.credentials.SESSDATA.trim()) {
      throw new QrAuthVerificationError("Login succeeded without SESSDATA; existing credentials were not overwritten");
    }
    const verification = await this.checkAuthImpl(result.credentials, this.timeoutMs);
    if (verification.state !== "valid") {
      throw new QrAuthVerificationError(
        `Credential verification failed (${verification.state}): ${verification.message ?? "unknown reason"}; existing credentials were not overwritten`,
      );
    }

    this.saveAuthImpl(this.options.authFile, result.credentials);
    if (this.onAuthSaved) {
      await Promise.resolve(this.onAuthSaved()).catch(() => {});
    }
    return {
      status: "confirmed",
      ...(verification.uname ? { uname: verification.uname } : {}),
      ...(verification.mid !== undefined ? { mid: verification.mid } : {}),
      updatedAt: result.credentials.updatedAt,
    };
  }

  cancel(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }
}
