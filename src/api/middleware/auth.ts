import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  const length = Math.max(left.length, right.length);
  const paddedLeft = Buffer.alloc(length);
  const paddedRight = Buffer.alloc(length);
  left.copy(paddedLeft);
  right.copy(paddedRight);
  return timingSafeEqual(paddedLeft, paddedRight) && left.length === right.length;
}

function bearer(header: string | undefined): string | undefined {
  return header?.match(/^Bearer (.+)$/i)?.[1];
}

export function adminAuthMiddleware(adminApiToken: string): MiddlewareHandler {
  return async (c, next) => {
    if (!adminApiToken) return c.json({ ok: false, error: "Admin API token is not configured" }, 503);
    const token = bearer(c.req.header("Authorization"));
    if (token === undefined || !constantTimeEqual(token, adminApiToken)) return c.json({ ok: false, error: "Unauthorized" }, 401);
    await next();
  };
}

export function publicAuthMiddleware(publicApiKey: string | (() => string)): MiddlewareHandler {
  const resolveKey = typeof publicApiKey === "function" ? publicApiKey : () => publicApiKey;
  return async (c, next) => {
    const activeKey = resolveKey();
    if (!activeKey) return next();
    const token = bearer(c.req.header("Authorization"));
    const key = c.req.query("key");
    if (!(token !== undefined && constantTimeEqual(token, activeKey)) &&
        !(key !== undefined && constantTimeEqual(key, activeKey))) return c.json({ ok: false, error: "Unauthorized" }, 401);
    await next();
  };
}
