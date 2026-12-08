CREATE TABLE IF NOT EXISTS alert_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('smtp', 'onebot', 'webhook')),
  config_json TEXT NOT NULL,
  categories_json TEXT NOT NULL DEFAULT '["cookie_expired","risk_control"]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alert_channels_enabled ON alert_channels(enabled, type);
