import { Hono, type Context } from "hono";
import { BiliRiskControlError, type BiliGatewayService } from "../../gateway/index.js";
import { constantTimeEqual } from "../middleware/auth.js";

const uidPattern = /^\d+$/;
const bvidPattern = /^BV[0-9A-Za-z]+$/;

class InvalidParamsError extends Error {}

function positiveInt(value: string, name: string, max = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!uidPattern.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new InvalidParamsError(`${name} must be an integer from 1 to ${max}`);
  }
  return number;
}

function booleanParam(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new InvalidParamsError(`${name} must be true or false`);
}

function validateUid(uid: string): void {
  if (!uidPattern.test(uid)) throw new InvalidParamsError("uid must contain only digits");
}

export interface BiliGatewayRouteOptions {
  token: string | (() => string);
  enabled?: () => boolean;
  service: BiliGatewayService;
}

export function createBiliGatewayRoutes({ token, enabled, service }: BiliGatewayRouteOptions): Hono {
  const app = new Hono();
  const resolveToken = typeof token === "function" ? token : () => token;
  const isEnabled = enabled ?? (() => true);

  app.use("/api/bili/*", async (c, next) => {
    if (!isEnabled()) return c.json({ ok: false, error: "Not found" }, 404);
    const activeToken = resolveToken().trim();
    const bearer = c.req.header("Authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (!activeToken || bearer === undefined || !constantTimeEqual(bearer, activeToken)) {
      return c.json({ ok: false, code: "UNAUTHORIZED", error: "Unauthorized" }, 401);
    }
    await next();
  });

  const handle = (fn: (c: Context) => Promise<Response>) => async (c: Context) => {
    try {
      return await fn(c);
    } catch (error) {
      if (error instanceof InvalidParamsError) {
        return c.json({ ok: false, code: "INVALID_PARAMS", error: error.message }, 400);
      }
      if (error instanceof BiliRiskControlError) {
        return c.json({
          ok: false,
          code: "RISK_CONTROL_OPEN",
          error: error.message,
          retryAfterSec: service.getCooldownRemainingSec(),
          cookieState: service.getCachedCookieState(),
        }, 503);
      }
      return c.json({
        ok: false,
        code: "UPSTREAM_ERROR",
        error: error instanceof Error ? error.message : String(error),
      }, 502);
    }
  };

  app.get("/api/bili/status", handle(async c => {
    const refreshAuth = booleanParam(c.req.query("refreshAuth"), "refreshAuth");
    return c.json({ ok: true, ...await service.getStatus({ refreshAuth }) });
  }));

  app.get("/api/bili/up/:uid/collections", handle(async c => {
    const { uid } = c.req.param();
    validateUid(uid);
    const page = positiveInt(c.req.query("page") ?? "1", "page");
    const pageSize = positiveInt(c.req.query("pageSize") ?? "20", "pageSize", 50);
    return c.json({ ok: true, items: await service.getUpCollections(uid, page, pageSize) });
  }));

  app.get("/api/bili/up/:uid/collections/:kind/:id/videos", handle(async c => {
    const { uid, kind, id } = c.req.param();
    validateUid(uid);
    if (kind !== "season" && kind !== "series") throw new InvalidParamsError("kind must be season or series");
    const collectionId = positiveInt(id, "id");
    const page = positiveInt(c.req.query("page") ?? "1", "page");
    const pageSize = positiveInt(c.req.query("pageSize") ?? "30", "pageSize", 50);
    return c.json({ ok: true, items: await service.getUpCollectionVideos(uid, kind, collectionId, page, pageSize) });
  }));

  app.get("/api/bili/up/:uid/videos", handle(async c => {
    const { uid } = c.req.param();
    validateUid(uid);
    const page = positiveInt(c.req.query("page") ?? "1", "page");
    const pageSize = positiveInt(c.req.query("pageSize") ?? "30", "pageSize", 50);
    return c.json({ ok: true, items: await service.getUpVideos(uid, page, pageSize) });
  }));

  app.get("/api/bili/search/videos", handle(async c => {
    const keyword = c.req.query("keyword")?.trim();
    if (!keyword) throw new InvalidParamsError("keyword is required");
    const page = positiveInt(c.req.query("page") ?? "1", "page");
    const order = c.req.query("order") ?? "pubdate";
    if (order !== "pubdate" && order !== "totalrank" && order !== "click") {
      throw new InvalidParamsError("order must be pubdate, totalrank, or click");
    }
    return c.json({ ok: true, items: await service.searchVideos(keyword, page, order) });
  }));

  app.get("/api/bili/video/:bvid", handle(async c => {
    const { bvid } = c.req.param();
    if (!bvidPattern.test(bvid)) throw new InvalidParamsError("Invalid bvid");
    const includeTags = booleanParam(c.req.query("includeTags"), "includeTags");
    const includeReplies = booleanParam(c.req.query("includeReplies"), "includeReplies");
    const replyPageSize = positiveInt(c.req.query("replyPageSize") ?? "10", "replyPageSize", 20);
    const result = await service.getVideoDetail(bvid, { includeTags, includeReplies, replyPageSize });
    return c.json({ ok: true, ...result });
  }));

  app.post("/api/bili/videos/availability", handle(async c => {
    let body: { bvids?: unknown } | null;
    try {
      body = await c.req.json();
    } catch {
      throw new InvalidParamsError("Body must be valid JSON");
    }
    const bvids = body?.bvids;
    if (!Array.isArray(bvids) || bvids.length > 500 ||
        !bvids.every((bvid): bvid is string => typeof bvid === "string" && bvidPattern.test(bvid))) {
      throw new InvalidParamsError("bvids must be an array of up to 500 valid BVIDs");
    }
    const unique = [...new Set(bvids)];
    if (unique.length > 50) throw new InvalidParamsError("bvids must contain at most 50 distinct BVIDs");
    return c.json({ ok: true, ...await service.checkVideosAvailability(unique) });
  }));

  return app;
}
