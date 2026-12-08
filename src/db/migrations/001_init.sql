-- 1. 受监控主播配置表
CREATE TABLE IF NOT EXISTS channels (
  uid TEXT PRIMARY KEY,                          -- B 站用户 UID（字符串存储，防大整数精度问题，如 '2132180406'）
  room_id TEXT NOT NULL UNIQUE,                  -- B 站直播间真实长号 room_id（如 '25034104'；若初建仅知短号需先调 get_info 解析为长号）
  uname TEXT NOT NULL DEFAULT '',                -- 主播昵称（轮询时可自动同步最新昵称）
  face_url TEXT,                                 -- 主播头像原始 URL
  face_hash TEXT,                                -- 本地缓存头像文件名（如 'b3cd8fd562d10454.jpg'）
  enabled INTEGER NOT NULL DEFAULT 1,            -- 是否启用监控：1=启用，0=暂停
  tags_json TEXT NOT NULL DEFAULT '[]',          -- 自定义分组标签 JSON 数组，如 '["vup"]'
  meta_json TEXT NOT NULL DEFAULT '{}',          -- 扩展元数据 JSON（如签名、历史粉丝数快照等）
  created_at TEXT NOT NULL,                      -- ISO-8601 UTC
  updated_at TEXT NOT NULL                       -- ISO-8601 UTC
);

CREATE INDEX IF NOT EXISTS idx_channels_enabled ON channels(enabled);

-- 2. 通用直播场次表
CREATE TABLE IF NOT EXISTS live_sessions (
  live_id TEXT PRIMARY KEY,                      -- 场次唯一 ID：采集自建为 'bili:{roomId}:{startSec}'，Danmakus 导入保留原 UUID
  source TEXT NOT NULL,                          -- 数据来源枚举：'danmakus' | 'bili_poll' | 'manual'
  streamer_uid TEXT NOT NULL,                    -- 关联主播 UID（对应 channels.uid）
  room_id TEXT,                                  -- 直播间真实长号 room_id
  title TEXT NOT NULL DEFAULT '',                -- 当前/最终直播标题
  title_history_json TEXT NOT NULL DEFAULT '[]', -- 标题与分区变更轨迹：Array<{ title: string, area: string | null, parentArea?: string | null, at: number }>
  parent_area TEXT,                              -- 父分区名称（如 '虚拟主播'）
  area TEXT,                                     -- 子分区名称（如 '虚拟日常'）
  cover_url TEXT,                                -- B 站原始封面 URL
  cover_hash TEXT,                               -- 本地去重封面文件名（如 '1847ba77650b0b3b.jpg'）
  start_ms INTEGER NOT NULL,                     -- 开播时间戳（UTC ms）
  stop_ms INTEGER,                               -- 下播时间戳（UTC ms；直播中为 NULL）
  last_seen_ms INTEGER,                          -- 最近一次观测到在播的时间戳（UTC ms）
  duration_sec INTEGER,                          -- 直播总时长（秒；直播中为 NULL，结单时 round((stop_ms - start_ms) / 1000)）
  stream_date TEXT NOT NULL,                     -- 开播归属日期（Asia/Shanghai 'YYYY-MM-DD'）
  start_time TEXT NOT NULL,                      -- 开播归属时刻（Asia/Shanghai 'HH:mm'，24 小时制）
  is_finish INTEGER NOT NULL DEFAULT 0,          -- 是否已结单：0=直播中，1=已下播
  peak_online INTEGER,                           -- 本场观测到的最高在线/人气值（bili_poll 采样聚合或历史 maxOnlineCount）
  peak_watched INTEGER,                          -- 本场观测到的最高看过人数（watched_show.num，不可用时为 NULL）
  danmakus_count INTEGER,                        -- 弹幕总数（历史 Danmakus 导入保留，bili_poll 默认为 NULL）
  total_income REAL,                             -- 营收总额（历史 Danmakus 导入保留，bili_poll 默认为 NULL）
  watch_count INTEGER,                           -- 观看人数汇总（历史 Danmakus 导入或最终 peak_watched 回填）
  raw_json TEXT,                                 -- 原始响应精简快照 JSON（Danmakus 导入时必须剔除 versions 字段）
  created_at TEXT NOT NULL,                      -- ISO-8601 UTC
  updated_at TEXT NOT NULL                       -- ISO-8601 UTC
);

CREATE INDEX IF NOT EXISTS idx_live_sessions_uid_finish_start
  ON live_sessions(streamer_uid, is_finish, start_ms DESC);
CREATE INDEX IF NOT EXISTS idx_live_sessions_uid_date_start
  ON live_sessions(streamer_uid, stream_date DESC, start_ms DESC);
CREATE INDEX IF NOT EXISTS idx_live_sessions_date_start
  ON live_sessions(stream_date, start_ms DESC);

-- 3. 直播过程轻量采样表（每 2~5 分钟写入一行）
CREATE TABLE IF NOT EXISTS session_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  live_id TEXT NOT NULL REFERENCES live_sessions(live_id) ON DELETE CASCADE,
  sampled_at_ms INTEGER NOT NULL,                -- 采样时间（UTC ms）
  title TEXT NOT NULL,                           -- 采样时刻标题
  parent_area TEXT,                              -- 采样时刻父分区
  area TEXT,                                     -- 采样时刻子分区
  online_count INTEGER,                          -- 当时在线/人气值（B 站 online 字段）
  watched_count INTEGER                          -- 当时累计看过人数（B 站 watched_show.num，若无则 NULL）
);

CREATE INDEX IF NOT EXISTS idx_session_samples_live_time
  ON session_samples(live_id, sampled_at_ms ASC);

-- 4. 下游 Webhook 订阅配置表
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,                           -- 订阅唯一标识（UUID 或语义 slug，如 'webhook-prod'）
  name TEXT NOT NULL,                            -- 订阅名称说明
  streamer_uid TEXT,                             -- 过滤特定主播 UID；为 NULL 时表示订阅全局所有启用主播
  url TEXT NOT NULL,                             -- 目标接收 URL（如 'https://example.com/api/webhook'）
  auth_token TEXT,                               -- 可选 Bearer Token（非空时发送 Authorization: Bearer <auth_token>）
  format TEXT NOT NULL DEFAULT 'generic',        -- 负载格式枚举：'generic' | 'feishu' | 'wecom' | 'dingtalk'
  events_json TEXT NOT NULL DEFAULT '["live_start","live_update","live_end"]', -- 订阅事件列表
  enabled INTEGER NOT NULL DEFAULT 1,            -- 是否启用：1=启用，0=停用
  created_at TEXT NOT NULL,                      -- ISO-8601 UTC
  updated_at TEXT NOT NULL                       -- ISO-8601 UTC
);

CREATE INDEX IF NOT EXISTS idx_webhook_subs_enabled_uid
  ON webhook_subscriptions(enabled, streamer_uid);

-- 5. Webhook 持久化投递与指数退避重试队列表
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,                      -- 'live_start' | 'live_update' | 'live_end'
  live_id TEXT NOT NULL,                         -- 关联场次 ID
  payload_json TEXT NOT NULL,                    -- 已按目标 format 渲染完毕的请求体 JSON 字符串
  status TEXT NOT NULL DEFAULT 'pending',        -- 状态枚举：'pending' | 'retrying' | 'succeeded' | 'cancelled' | 'dead'
  attempts INTEGER NOT NULL DEFAULT 0,           -- 已尝试投递次数
  next_retry_at INTEGER NOT NULL,                -- 下次可执行投递时间戳（UTC ms，初建时等于当前时间）
  last_error TEXT,                               -- 最近一次失败原因（HTTP 状态码 + 响应摘要或网络异常信息）
  created_at TEXT NOT NULL,                      -- ISO-8601 UTC
  updated_at TEXT NOT NULL                       -- ISO-8601 UTC
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_sub_fifo
  ON webhook_deliveries(subscription_id, id ASC)
  WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_queue
  ON webhook_deliveries(status, next_retry_at ASC)
  WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_live
  ON webhook_deliveries(live_id, created_at DESC);
