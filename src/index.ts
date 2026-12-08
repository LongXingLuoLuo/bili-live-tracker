import { serve } from "@hono/node-server";
import { createApp, type AppDependencies } from "./api/app.js";
import { BilibiliClient } from "./bili/client.js";
import { isBiliGatewayEnabled, loadBiliGatewayConfig, loadConfig, loadDotEnvIfPresent } from "./config.js";
import { createDatabase } from "./db/client.js";
import { BiliGatewayService, MultiChannelAlertNotifier, SmtpAlertNotifier } from "./gateway/index.js";
import { importDanmakusPayload } from "./importer/danmakus.js";
import { TrackerScheduler } from "./tracker/scheduler.js";
import { WebhookDispatcher } from "./webhook/dispatcher.js";
import { WebhookWorker } from "./webhook/worker.js";

loadDotEnvIfPresent();
const config = loadConfig();
const appDb = createDatabase(config.dbPath);

const biliClient = new BilibiliClient({ timeoutMs: config.biliHttpTimeoutMs });
const webhookDispatcher = new WebhookDispatcher({ appDb });
const webhookWorker = new WebhookWorker({
  appDb,
  timeoutMs: config.webhookTimeoutMs,
  pollIntervalMs: config.webhookPollIntervalMs,
});

const scheduler = new TrackerScheduler({
  appDb,
  config,
  biliClient,
  onEvents: (events) => {
    webhookDispatcher.dispatch(events);
  },
  onAfterCommit: () => {
    webhookWorker.nudge();
  },
});
const gatewayEnabled = isBiliGatewayEnabled();
let gatewayConfig: ReturnType<typeof loadBiliGatewayConfig> | undefined;
let envSmtpFallback: SmtpAlertNotifier | undefined;
try {
  gatewayConfig = loadBiliGatewayConfig();
  envSmtpFallback = new SmtpAlertNotifier({
    host: gatewayConfig.alertSmtpHost,
    port: gatewayConfig.alertSmtpPort,
    secure: gatewayConfig.alertSmtpSecure,
    user: gatewayConfig.alertSmtpUser,
    pass: gatewayConfig.alertSmtpPass,
    from: gatewayConfig.alertSmtpFrom,
    to: gatewayConfig.alertSmtpTo,
  });
} catch (error) {
  if (gatewayEnabled) console.error("Failed to load Bili Gateway configuration:", error);
}
const alertNotifier = new MultiChannelAlertNotifier({ db: appDb.db, envSmtpFallback });

let biliGateway: AppDependencies["biliGateway"];
if (gatewayEnabled && gatewayConfig) {
  try {
    const token = gatewayConfig.biliGatewayToken.trim();
    if (!token) throw new Error("BILI_GATEWAY_TOKEN is required when Bili Gateway is enabled");
    const service = new BiliGatewayService({
      authFile: gatewayConfig.biliAuthFile,
      minDelayMs: gatewayConfig.biliGatewayMinDelayMs,
      maxDelayMs: gatewayConfig.biliGatewayMaxDelayMs,
      circuitCooldownSec: gatewayConfig.biliGatewayCircuitCooldownSec,
      notifier: alertNotifier,
    });
    biliGateway = { token, service };
  } catch (error) {
    console.error("Failed to initialize Bili Gateway, continuing with live tracker only:", error);
  }
}

const app = createApp({
  appDb,
  config,
  getPollerStatus: () => scheduler.getStatus(),
  biliGateway,
  alertNotifier,
  triggerPoll: (uid) => scheduler.pollOnce(uid),
  resolveChannelByUid: async (uid) => {
    const map = await biliClient.fetchStatusByUids([uid]);
    const item = map.get(uid);
    if (!item || !item.roomId) return null;
    return { roomId: item.roomId, uname: item.uname, faceUrl: item.faceUrl };
  },
  importDanmakus: (payload, options) =>
    importDanmakusPayload(appDb, payload, {
      ...options,
      coversTargetDir: config.coversDir,
      copyCovers: config.downloadCovers,
    }),
  onDeliveryRetryRequested: () => webhookWorker.nudge(),
});

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`bili-live-tracker listening on http://${info.address}:${info.port} (downloadCovers=${config.downloadCovers}, biliGateway=${Boolean(biliGateway)})`);
});

webhookWorker.start();
scheduler.start();

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  const closeHttp = new Promise<void>((resolve) => server.close(() => resolve()));
  const drain = Promise.allSettled([closeHttp, scheduler.stop(), webhookWorker.stop()]);
  const deadline = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    timer.unref();
  });
  void Promise.race([drain, deadline]).finally(() => {
    appDb.close();
    process.exit(0);
  });
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
