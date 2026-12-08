import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BiliAuthCredentials, CookieState } from "./types.js";

export const BILI_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function loadBiliAuth(filePath: string): BiliAuthCredentials | null {
  try { return JSON.parse(readFileSync(filePath, "utf8")) as BiliAuthCredentials; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function saveBiliAuth(filePath: string, creds: BiliAuthCredentials): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(creds, null, 2)); } finally { closeSync(fd); }
    try { chmodSync(tempPath, 0o600); } catch { /* Windows may not support chmod. */ }
    renameSync(tempPath, filePath);
  } finally {
    try { unlinkSync(tempPath); } catch { /* Already renamed or cleanup failed. */ }
  }
}

export function formatCookieHeader(creds: BiliAuthCredentials | null): string | undefined {
  if (!creds) return undefined;
  return (["SESSDATA", "bili_jct", "DedeUserID", "buvid3", "buvid4"] as const)
    .filter(key => creds[key]).map(key => `${key}=${creds[key]}`).join("; ") || undefined;
}

export async function generateQrLogin(fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): Promise<{ url: string; qrcodeKey: string }> {
  const response = await fetchImpl("https://passport.bilibili.com/x/passport-login/web/qrcode/generate", { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`QR login HTTP ${response.status}`);
  const body = await response.json() as { code: number; message?: string; data?: { url: string; qrcode_key: string } };
  if (body.code !== 0 || !body.data) throw new Error(body.message || "QR login generation failed");
  return { url: body.data.url, qrcodeKey: body.data.qrcode_key };
}

export async function pollQrLogin(qrcodeKey: string, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): Promise<
  { status: "waiting" | "scanned" | "expired"; message: string } | { status: "confirmed"; credentials: BiliAuthCredentials }
> {
  const response = await fetchImpl(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`QR poll HTTP ${response.status}`);
  const body = await response.json() as { code: number; message?: string; data?: { code: number; message?: string; refresh_token?: string } };
  if (body.code !== 0 || !body.data) throw new Error(body.message || "QR poll failed");
  const data = body.data;
  if (data.code === 86101) return { status: "waiting", message: data.message || "" };
  if (data.code === 86090) return { status: "scanned", message: data.message || "" };
  if (data.code === 86038) return { status: "expired", message: data.message || "" };
  if (data.code !== 0) throw new Error(data.message || `QR poll code ${data.code}`);
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headers.getSetCookie?.() ?? [];
  const combined = (cookies.length ? cookies : [headers.get("set-cookie") || ""]).join(", ");
  const cookie = (name: string) => combined.match(new RegExp(`(?:^|[,;]\\s*)${name}=([^;,]*)`))?.[1] || "";
  const credentials: BiliAuthCredentials = { SESSDATA: cookie("SESSDATA"), bili_jct: cookie("bili_jct"), DedeUserID: cookie("DedeUserID"), buvid3: "", buvid4: "", refresh_token: data.refresh_token || "", updatedAt: new Date().toISOString() };
  try {
    const spi = await fetchImpl("https://api.bilibili.com/x/frontend/finger/spi", { signal: AbortSignal.timeout(timeoutMs) });
    if (spi.ok) {
      const payload = await spi.json() as { code: number; data?: { b_3?: string; b_4?: string } };
      if (payload.code === 0) { credentials.buvid3 = payload.data?.b_3 || ""; credentials.buvid4 = payload.data?.b_4 || ""; }
    }
  } catch { /* Fingerprint is optional. */ }
  return { status: "confirmed", credentials };
}

export async function checkBiliAuth(creds: BiliAuthCredentials | null, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): Promise<{
  state: CookieState; message?: string; uname?: string; mid?: number; wbiImgUrl?: string; wbiSubUrl?: string; riskControl?: boolean;
}> {
  if (!creds) return { state: "none" };
  try {
    const headers: Record<string, string> = { "User-Agent": BILI_USER_AGENT, Referer: "https://www.bilibili.com/", Accept: "application/json" };
    const cookie = formatCookieHeader(creds);
    if (cookie) headers.Cookie = cookie;
    const response = await fetchImpl("https://api.bilibili.com/x/web-interface/nav", { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 412 || response.status === 429) return { state: "error", message: `HTTP ${response.status}`, riskControl: true };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { code: number; message?: string; data?: { isLogin?: boolean; uname?: string; mid?: number; wbi_img?: { img_url?: string; sub_url?: string } } };
    if (body.code === -352 || body.code === -412) return { state: "error", message: body.message || `Bilibili code ${body.code}`, riskControl: true };
    if (body.code === 0 && body.data?.isLogin === true) return { state: "valid", uname: body.data.uname, mid: body.data.mid, wbiImgUrl: body.data.wbi_img?.img_url, wbiSubUrl: body.data.wbi_img?.sub_url };
    if (body.code === -101 || body.data?.isLogin === false) return { state: "expired", message: body.message || "Login expired" };
    return { state: "error", message: body.message || `Bilibili code ${body.code}` };
  } catch (error) { return { state: "error", message: error instanceof Error ? error.message : String(error) }; }
}
