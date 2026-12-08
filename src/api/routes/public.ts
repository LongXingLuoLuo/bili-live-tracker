import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import type { AppDependencies } from "../app.js";
import { publicAuthMiddleware } from "../middleware/auth.js";
import { listChannelsWithSummary } from "../../db/repositories/channels.js";
import { getSessionByUidAndLiveId, queryChannelLives, toLiveSessionDto } from "../../db/repositories/sessions.js";
import { listSamplesByLiveId } from "../../db/repositories/samples.js";

export function createPublicRoutes(deps: AppDependencies): Hono {
  const app = new Hono();
  const auth = publicAuthMiddleware(() => deps.settingsManager?.getEffective().publicApiKey ?? deps.config.publicApiKey);
  app.use("/api/v1/channels", auth);
  app.use("/api/v1/channels/*", auth);
  app.get("/api/v1/channels", c => c.json({ ok: true, items: listChannelsWithSummary(deps.appDb.db) }));
  app.get("/api/v1/channels/:uid/lives", c => {
    const date = c.req.query("date");
    if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) ||
      new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)) {
      return c.json({ ok: false, error: "Invalid date" }, 400);
    }
    const rawLimit = c.req.query("limit");
    if (rawLimit !== undefined && !/^-?\d+$/.test(rawLimit)) return c.json({ ok: false, error: "Invalid limit" }, 400);
    const limit = rawLimit === undefined ? 50 : Math.min(200, Math.max(1, Number(rawLimit)));
    const truthy = (value: string | undefined) => value === "1" || value === "true";
    const items = queryChannelLives(deps.appDb.db, { uid: c.req.param("uid"), date, q: c.req.query("q")?.trim(),
      limit, includeShort: truthy(c.req.query("includeShort")), includeActive: truthy(c.req.query("includeActive")) });
    return c.json({ ok: true, items });
  });
  app.get("/api/v1/channels/:uid/lives/:liveId", c => {
    const { uid, liveId } = c.req.param();
    const row = getSessionByUidAndLiveId(deps.appDb.db, uid, liveId);
    if (!row) return c.json({ ok: false, error: "Live session not found" }, 404);
    const samples = listSamplesByLiveId(deps.appDb.db, liveId).map(s => ({
      sampledAtMs: s.sampled_at_ms, title: s.title, parentArea: s.parent_area, area: s.area,
      onlineCount: s.online_count, watchedCount: s.watched_count,
    }));
    return c.json({ ok: true, item: { ...toLiveSessionDto(row), samples } });
  });
  app.get("/covers/:fileName", async c => {
    const fileName = c.req.param("fileName");
    if (!/^[a-f0-9]{16}\.[a-z0-9]{1,10}$/.test(fileName)) return c.json({ ok: false, error: "Invalid cover filename" }, 400);
    try {
      const data = await readFile(path.join(deps.config.coversDir, fileName));
      const types: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
      return new Response(data, { headers: { "Content-Type": types[path.extname(fileName).slice(1)] ?? "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable" } });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return c.json({ ok: false, error: "Cover not found" }, 404);
      throw error;
    }
  });
  return app;
}
