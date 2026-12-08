import { Hono } from "hono";
import type { AppDependencies } from "../app.js";
import { countEnabledChannels } from "../../db/repositories/channels.js";
import { countActiveSessions } from "../../db/repositories/sessions.js";
import { getDeliveryStats } from "../../db/repositories/webhooks.js";

export function createHealthRoute(deps: AppDependencies): Hono {
  const app = new Hono();
  app.get("/health", async c => {
    const sqlite = deps.appDb.ping();
    const db = deps.appDb.db;
    let biliGateway;
    if (deps.biliGateway && (deps.biliGateway.enabled?.() ?? true)) {
      try {
        const { cookieState, globalCircuitOpen, replyCircuitOpen, cooldownRemainingSec } =
          await deps.biliGateway.service.getStatus();
        biliGateway = { enabled: true, cookieState, globalCircuitOpen, replyCircuitOpen, cooldownRemainingSec };
      } catch (error) {
        console.warn("Failed to read Bili Gateway status:", error);
      }
    }
    const body = {
      ok: sqlite.connected, service: "bili-live-tracker", timestamp: new Date().toISOString(), sqlite,
      poller: { ...deps.getPollerStatus(), enabledChannels: sqlite.connected ? countEnabledChannels(db) : 0,
        activeStreams: sqlite.connected ? countActiveSessions(db) : 0 },
      webhooks: sqlite.connected ? getDeliveryStats(db) : { pendingDeliveries: 0, deadLetterDeliveries: 0 },
      ...(biliGateway ? { biliGateway } : {}),
    };
    return c.json(body, sqlite.connected ? 200 : 503);
  });
  return app;
}
