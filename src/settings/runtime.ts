import { z } from "zod";
import type { AppConfig, BiliGatewayConfig } from "../config.js";
import type { AppDatabase } from "../db/client.js";
import { deleteAllAppSettings, deleteAppSetting, listAppSettings, upsertAppSetting } from "../db/repositories/settings.js";
import { BILI_USER_AGENT } from "../gateway/auth.js";

const positiveInt = z.number().int().positive();
const nonNegativeInt = z.number().int().min(0);

export const runtimeSettingSchemas = {
  publicApiKey: z.string(),
  biliGatewayEnabled: z.boolean(),
  biliGatewayToken: z.string(),
  downloadCovers: z.boolean(),
  pollIntervalMs: positiveInt,
  sampleIntervalMs: positiveInt,
  mergeWindowMs: positiveInt,
  offlineGraceMs: positiveInt,
  biliHttpTimeoutMs: positiveInt,
  biliBatchDelayMs: nonNegativeInt,
  biliUserAgent: z.string().trim().min(1),
  webhookTimeoutMs: positiveInt,
  webhookPollIntervalMs: positiveInt,
  biliGatewayMinDelayMs: nonNegativeInt,
  biliGatewayMaxDelayMs: nonNegativeInt,
  biliGatewayTimeoutMs: positiveInt,
  biliGatewayCircuitCooldownSec: positiveInt,
  alertHttpTimeoutMs: positiveInt,
  alertCookieExpiredCooldownMs: nonNegativeInt,
  alertRiskControlCooldownMs: nonNegativeInt,
  alertMessagePrefix: z.string(),
} as const;

export type RuntimeSettingKey = keyof typeof runtimeSettingSchemas;

export type RuntimeSettings = {
  [K in RuntimeSettingKey]: z.infer<(typeof runtimeSettingSchemas)[K]>;
};

export const RUNTIME_SETTING_KEYS = Object.keys(runtimeSettingSchemas) as RuntimeSettingKey[];

export const runtimeSettingsPatchSchema = z.object(
  Object.fromEntries(
    RUNTIME_SETTING_KEYS.map((key) => [key, runtimeSettingSchemas[key].nullable().optional()]),
  ) as { [K in RuntimeSettingKey]: z.ZodOptional<z.ZodNullable<(typeof runtimeSettingSchemas)[K]>> },
).strict();

export type RuntimeSettingsPatch = z.infer<typeof runtimeSettingsPatchSchema>;

export interface RuntimeSettingsSnapshot {
  values: RuntimeSettings;
  defaults: RuntimeSettings;
  overrides: Partial<RuntimeSettings>;
  sources: Record<RuntimeSettingKey, "db" | "env">;
}

export const SECRET_SETTING_KEYS = ["publicApiKey", "biliGatewayToken"] as const;

function maskSettingSecret(secret: string): string {
  if (!secret) return "";
  return secret.length <= 8 ? "***" : `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

function maskSettingsObject<T extends Partial<RuntimeSettings>>(obj: T): T {
  const copy = { ...obj };
  for (const key of SECRET_SETTING_KEYS) {
    if (typeof copy[key] === "string") {
      copy[key] = maskSettingSecret(copy[key] as string) as T[typeof key];
    }
  }
  return copy;
}

export interface MaskedRuntimeSettingsSnapshot extends RuntimeSettingsSnapshot {
  secretStatus: {
    hasPublicApiKey: boolean;
    hasBiliGatewayToken: boolean;
  };
}

export function isRuntimeSettingKey(key: string): key is RuntimeSettingKey {
  return Object.hasOwn(runtimeSettingSchemas, key);
}

export function buildDefaultRuntimeSettings(
  config: AppConfig,
  gatewayConfig?: Partial<BiliGatewayConfig>,
): RuntimeSettings {
  return {
    publicApiKey: config.publicApiKey,
    biliGatewayEnabled: gatewayConfig?.biliGatewayEnabled ?? false,
    biliGatewayToken: gatewayConfig?.biliGatewayToken ?? "",
    downloadCovers: config.downloadCovers,
    pollIntervalMs: config.pollIntervalMs,
    sampleIntervalMs: config.sampleIntervalMs,
    mergeWindowMs: config.mergeWindowMs,
    offlineGraceMs: config.offlineGraceMs,
    biliHttpTimeoutMs: config.biliHttpTimeoutMs,
    biliBatchDelayMs: config.biliBatchDelayMs,
    biliUserAgent: gatewayConfig?.biliUserAgent ?? config.biliUserAgent ?? BILI_USER_AGENT,
    webhookTimeoutMs: config.webhookTimeoutMs,
    webhookPollIntervalMs: config.webhookPollIntervalMs,
    biliGatewayMinDelayMs: gatewayConfig?.biliGatewayMinDelayMs ?? 3000,
    biliGatewayMaxDelayMs: gatewayConfig?.biliGatewayMaxDelayMs ?? 5000,
    biliGatewayTimeoutMs: gatewayConfig?.biliGatewayTimeoutMs ?? 15000,
    biliGatewayCircuitCooldownSec: gatewayConfig?.biliGatewayCircuitCooldownSec ?? 1800,
    alertHttpTimeoutMs: gatewayConfig?.alertHttpTimeoutMs ?? 10000,
    alertCookieExpiredCooldownMs: gatewayConfig?.alertCookieExpiredCooldownMs ?? 86_400_000,
    alertRiskControlCooldownMs: gatewayConfig?.alertRiskControlCooldownMs ?? 10_800_000,
    alertMessagePrefix: gatewayConfig?.alertMessagePrefix ?? "[bili-live-tracker]",
  };
}

export class RuntimeSettingsManager {
  private readonly defaults: RuntimeSettings;
  private overrides: Partial<RuntimeSettings> = {};
  private readonly listeners = new Set<(settings: RuntimeSettings) => void>();

  constructor(private readonly appDb: AppDatabase, defaults: RuntimeSettings) {
    this.defaults = { ...defaults };
    this.reloadFromDb();
  }

  reloadFromDb(): RuntimeSettings {
    const nextOverrides: Partial<RuntimeSettings> = {};
    for (const row of listAppSettings(this.appDb.db)) {
      if (!isRuntimeSettingKey(row.key)) continue;
      try {
        const parsedJson = JSON.parse(row.value_json);
        const validated = runtimeSettingSchemas[row.key].safeParse(parsedJson);
        if (validated.success) {
          (nextOverrides as Record<string, unknown>)[row.key] = validated.data;
        }
      } catch {
        // Ignore malformed JSON rows and fall back to env default.
      }
    }
    this.overrides = nextOverrides;
    return this.getEffective();
  }

  getEffective(): RuntimeSettings {
    return { ...this.defaults, ...this.overrides };
  }

  getSnapshot(): RuntimeSettingsSnapshot {
    const values = this.getEffective();
    const sources = Object.fromEntries(
      RUNTIME_SETTING_KEYS.map((key) => [key, Object.hasOwn(this.overrides, key) ? "db" : "env"]),
    ) as Record<RuntimeSettingKey, "db" | "env">;
    return {
      values,
      defaults: { ...this.defaults },
      overrides: { ...this.overrides },
      sources,
    };
  }

  getMaskedSnapshot(): MaskedRuntimeSettingsSnapshot {
    const snapshot = this.getSnapshot();
    return {
      values: maskSettingsObject(snapshot.values),
      defaults: maskSettingsObject(snapshot.defaults),
      overrides: maskSettingsObject(snapshot.overrides),
      sources: snapshot.sources,
      secretStatus: {
        hasPublicApiKey: Boolean(snapshot.values.publicApiKey),
        hasBiliGatewayToken: Boolean(snapshot.values.biliGatewayToken.trim()),
      },
    };
  }

  onChange(listener: (settings: RuntimeSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  patch(rawInput: unknown): { ok: true; snapshot: RuntimeSettingsSnapshot } | { ok: false; error: string } {
    const parsed = runtimeSettingsPatchSchema.safeParse(rawInput);
    if (!parsed.success) return { ok: false, error: parsed.error.message };

    const entries = Object.entries(parsed.data).filter(([, value]) => value !== undefined) as Array<[RuntimeSettingKey, unknown]>;
    const candidateOverrides: Partial<RuntimeSettings> = { ...this.overrides };
    for (const [key, value] of entries) {
      if (value === null) delete candidateOverrides[key];
      else (candidateOverrides as Record<string, unknown>)[key] = value;
    }

    const candidateEffective: RuntimeSettings = { ...this.defaults, ...candidateOverrides };
    if (candidateEffective.biliGatewayMaxDelayMs < candidateEffective.biliGatewayMinDelayMs) {
      return { ok: false, error: "biliGatewayMaxDelayMs must be greater than or equal to biliGatewayMinDelayMs" };
    }
    if (candidateEffective.biliGatewayEnabled && !candidateEffective.biliGatewayToken.trim()) {
      return { ok: false, error: "biliGatewayToken is required when biliGatewayEnabled is true" };
    }

    const now = new Date().toISOString();
    this.appDb.transaction(() => {
      for (const [key, value] of entries) {
        if (value === null) deleteAppSetting(this.appDb.db, key);
        else upsertAppSetting(this.appDb.db, key, JSON.stringify(value), now);
      }
    });

    this.overrides = candidateOverrides;
    this.emitChange();
    return { ok: true, snapshot: this.getSnapshot() };
  }

  reset(key?: RuntimeSettingKey): RuntimeSettingsSnapshot {
    if (key) {
      deleteAppSetting(this.appDb.db, key);
      const nextOverrides = { ...this.overrides };
      delete nextOverrides[key];
      this.overrides = nextOverrides;
    } else {
      deleteAllAppSettings(this.appDb.db);
      this.overrides = {};
    }
    this.emitChange();
    return this.getSnapshot();
  }

  private emitChange(): void {
    const effective = this.getEffective();
    for (const listener of this.listeners) {
      try {
        listener(effective);
      } catch (error) {
        console.error("Failed to apply runtime settings listener:", error);
      }
    }
  }
}
