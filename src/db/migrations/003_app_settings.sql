-- 7. 运行时热配置覆盖表（DB 覆盖优先于 .env 默认值）
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
