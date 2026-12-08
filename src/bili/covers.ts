import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function isValidCoverFileName(fileName: string): boolean { return /^[a-f0-9]{16}\.[a-z0-9]{1,10}$/.test(fileName); }
export function computeCoverFileName(imageUrl: string): string {
  const ext = path.extname(new URL(imageUrl).pathname).toLowerCase();
  return createHash("sha256").update(imageUrl).digest("hex").slice(0, 16) + (/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ".bin");
}
export async function ensureLocalCover(imageUrl: string | null, coversDir: string, options: { enabled: boolean; timeoutMs?: number; fetcher?: typeof fetch }): Promise<string | null> {
  if (!options.enabled || !imageUrl) return null;
  let tmp: string | undefined;
  try {
    const fileName = computeCoverFileName(imageUrl); const target = path.join(coversDir, fileName);
    try { await access(target); return fileName; } catch { /* download missing file */ }
    const response = await (options.fetcher ?? fetch)(imageUrl, { headers: { Referer: "https://live.bilibili.com/" }, signal: AbortSignal.timeout(options.timeoutMs ?? 8000) });
    if (!response.ok) throw new Error(`Cover HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    await mkdir(coversDir, { recursive: true });
    tmp = `${target}.${randomUUID()}.tmp`;
    await writeFile(tmp, data); await rename(tmp, target);
    return fileName;
  } catch (error) {
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
    console.warn("Cover download failed", error); return null;
  }
}
