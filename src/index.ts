import { serve } from "@hono/node-server";
import { createApp, type AppDependencies } from "./api/app.js";
import { BilibiliClient } from "./bili/client.js";
import { isBiliGatewayEnabled, loadBiliGatewayConfig, loadConfig, loadDotEnvIfPresent } from "./config.js";
import { createDatabase } from "./db/client.js";
import { BiliGatewayService, MultiChannelAlertNotifier, SmtpAlertNotifier } from "./gateway/index.js";
import { importDanmakusPayload } from "./importer/danmakus.js";
import { buildDefaultRuntimeSettings, RuntimeSettingsManager } from "./settings/runtime.js";
import { TrackerScheduler } from "./tracker/scheduler.js";
import { WebhookDispatcher } from "./webhook/dispatcher.js";
import { WebhookWorker } from "./webhook/worker.js";

loadDotEnvIfPresent();
const config = loadConfig();
const appDb = createDatabase(config.dbPath);

const gatewayEnabled = isBiliGatewayEnabled();
let gatewayConfig: ReturnType<typeof loadBiliGatewayConfig> | undefined;
let envSmtpFallback: SmtpAlertNotifier | undefined;
try {
  gatewayConfig = loadBiliGatewayConfig();
} catch (error) {
  if (gatewayEnabled) console.error("Failed to load Bili Gateway configuration:", error);
}

const settingsManager = new RuntimeSettingsManager(appDb, buildDefaultRuntimeSettings(config, gatewayConfig));
const runtime = settingsManager.getEffective();

if (gatewayConfig) {
  envSmtpFallback = new SmtpAlertNotifier({
    host: gatewayConfig.alertSmtpHost,
    port: gatewayConfig.alertSmtpPort,
    secure: gatewayConfig.alertSmtpSecure,
    user: gatewayConfig.alertSmtpUser,
    pass: gatewayConfig.alertSmtpPass,
    from: gatewayConfig.alertSmtpFrom,
    to: gatewayConfig.alertSmtpTo,
    cooldownMs: {
      cookie_expired: runtime.alertCookieExpiredCooldownMs,
      risk_control: runtime.alertRiskControlCooldownMs,
    },
  });
}

const biliClient = new BilibiliClient({
  timeoutMs: runtime.biliHttpTimeoutMs,
  batchDelayMs: runtime.biliBatchDelayMs,
  userAgent: runtime.biliUserAgent,
});
const webhookDispatcher = new WebhookDispatcher({ appDb });
const webhookWorker = new WebhookWorker({
  appDb,
  timeoutMs: runtime.webhookTimeoutMs,
  pollIntervalMs: runtime.webhookPollIntervalMs,
});

const scheduler = new TrackerScheduler({
  appDb,
  config: {
    ...config,
    downloadCovers: runtime.downloadCovers,
    pollIntervalMs: runtime.pollIntervalMs,
    sampleIntervalMs: runtime.sampleIntervalMs,
    mergeWindowMs: runtime.mergeWindowMs,
    offlineGraceMs: runtime.offlineGraceMs,
    biliHttpTimeoutMs: runtime.biliHttpTimeoutMs,
  },
  biliClient,
  onEvents: (events) => {
    webhookDispatcher.dispatch(events);
  },
  onAfterCommit: () => {
    webhookWorker.nudge();
  },
});

const alertNotifier = new MultiChannelAlertNotifier({
  db: appDb.db,
  envSmtpFallback,
  timeoutMs: runtime.alertHttpTimeoutMs,
  cooldownMs: {
    cookie_expired: runtime.alertCookieExpiredCooldownMs,
    risk_control: runtime.alertRiskControlCooldownMs,
  },
  messagePrefix: runtime.alertMessagePrefix,
});

let biliGateway: AppDependencies["biliGateway"];
try {
  const service = new BiliGatewayService({
    authFile: gatewayConfig?.biliAuthFile ?? config.biliAuthFile,
    minDelayMs: runtime.biliGatewayMinDelayMs,
    maxDelayMs: runtime.biliGatewayMaxDelayMs,
    timeoutMs: runtime.biliGatewayTimeoutMs,
    circuitCooldownSec: runtime.biliGatewayCircuitCooldownSec,
    userAgent: runtime.biliUserAgent,
    notifier: alertNotifier,
  });
  if (runtime.biliGatewayEnabled && !runtime.biliGatewayToken.trim()) {
    console.error("BILI_GATEWAY_TOKEN is required when Bili Gateway is enabled; gateway endpoints will stay disabled until a token is configured.");
  }
  biliGateway = {
    token: () => settingsManager.getEffective().biliGatewayToken.trim(),
    enabled: () => {
      const current = settingsManager.getEffective();
      return current.biliGatewayEnabled && Boolean(current.biliGatewayToken.trim());
    },
    service,
  };
} catch (error) {
  console.error("Failed to initialize Bili Gateway, continuing with live tracker only:", error);
}

settingsManager.onChange((next) => {
  biliClient.updateOptions({
    timeoutMs: next.biliHttpTimeoutMs,
    batchDelayMs: next.biliBatchDelayMs,
    userAgent: next.biliUserAgent,
  });
  scheduler.updateConfig({
    downloadCovers: next.downloadCovers,
    pollIntervalMs: next.pollIntervalMs,
    sampleIntervalMs: next.sampleIntervalMs,
    mergeWindowMs: next.mergeWindowMs,
    offlineGraceMs: next.offlineGraceMs,
    biliHttpTimeoutMs: next.biliHttpTimeoutMs,
  });
  webhookWorker.updateOptions({
    timeoutMs: next.webhookTimeoutMs,
    pollIntervalMs: next.webhookPollIntervalMs,
  });
  alertNotifier.updateOptions({
    timeoutMs: next.alertHttpTimeoutMs,
    cooldownMs: {
      cookie_expired: next.alertCookieExpiredCooldownMs,
      risk_control: next.alertRiskControlCooldownMs,
    },
    messagePrefix: next.alertMessagePrefix,
  });
  biliGateway?.service.updateOptions({
    minDelayMs: next.biliGatewayMinDelayMs,
    maxDelayMs: next.biliGatewayMaxDelayMs,
    timeoutMs: next.biliGatewayTimeoutMs,
    circuitCooldownSec: next.biliGatewayCircuitCooldownSec,
    userAgent: next.biliUserAgent,
  });
});

const app = createApp({
  appDb,
  config,
  getPollerStatus: () => scheduler.getStatus(),
  biliGateway,
  alertNotifier,
  settingsManager,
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
      copyCovers: settingsManager.getEffective().downloadCovers,
    }),
  onDeliveryRetryRequested: () => webhookWorker.nudge(),
});

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  const effective = settingsManager.getEffective();
  const gwActive = Boolean(biliGateway && (biliGateway.enabled?.() ?? true));
  console.log(`bili-live-tracker listening on http://${info.address}:${info.port} (downloadCovers=${effective.downloadCovers}, biliGateway=${gwActive})`);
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
