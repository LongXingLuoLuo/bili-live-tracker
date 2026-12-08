import { Hono } from "hono";
import type { AppDatabase } from "../db/client.js";
import type { AppConfig } from "../config.js";
import type { BiliQrLoginManager, MultiChannelAlertNotifier } from "../gateway/index.js";
import type { RuntimeSettingsManager } from "../settings/runtime.js";
import type { ImportSummary, PollerStatus, PollSummary } from "../types.js";
import { createHealthRoute } from "./routes/health.js";
import { createFaviconRoutes } from "./routes/favicon.js";
import { createPublicRoutes } from "./routes/public.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createBiliGatewayRoutes, type BiliGatewayRouteOptions } from "./routes/biliGateway.js";

export interface AppDependencies {
  appDb: AppDatabase;
  config: AppConfig;
  getPollerStatus: () => PollerStatus;
  biliGateway?: BiliGatewayRouteOptions;
  biliQrLogin?: BiliQrLoginManager;
  alertNotifier?: MultiChannelAlertNotifier;
  settingsManager?: RuntimeSettingsManager;
  triggerPoll: (uid?: string) => Promise<PollSummary>;
  resolveChannelByUid: (uid: string) => Promise<{ roomId: string; uname: string; faceUrl: string | null } | null>;
  importDanmakus: (payload: unknown, options?: { streamerUid?: string; maxItems?: number }) => ImportSummary;
  onDeliveryRetryRequested?: () => void;
}

export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();
  app.route("/", createHealthRoute(deps));
  app.route("/", createFaviconRoutes());
  app.route("/", createPublicRoutes(deps));
  app.route("/", createAdminRoutes(deps));
  if (deps.biliGateway) app.route("/", createBiliGatewayRoutes(deps.biliGateway));
  app.notFound(c => c.json({ ok: false, error: "Not found" }, 404));
  app.onError((err, c) => c.json({ ok: false, error: err instanceof Error ? err.message : "Internal server error" }, 500));
  return app;
}
