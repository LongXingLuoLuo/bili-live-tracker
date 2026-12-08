# HTTP API 与 Webhook 参考

## 健康检查

- `GET /health` — 返回 SQLite 连通性、轮询器状态、Webhook 队列统计，以及（启用时的）Bili Gateway 状态。

## 公共查询 API

若配置了 `PUBLIC_API_KEY`，调用以下接口需携带鉴权凭据；未配置时公开访问。

- `GET /api/v1/channels` — 获取频道列表、当前直播状态与场次统计摘要
- `GET /api/v1/channels/:uid/lives` — 查询某主播历史/当前场次（支持 `date=YYYY-MM-DD`、`q`、`limit`、`includeShort`、`includeActive`）
- `GET /api/v1/channels/:uid/lives/:liveId` — 获取单场直播详情及采样时间线
- `GET /covers/:fileName` — 读取本地缓存的封面/头像文件

## 管理 API

所有管理接口均需携带请求头 `Authorization: Bearer <ADMIN_API_TOKEN>`。未设置 `ADMIN_API_TOKEN` 时返回 `503`。

### 运行时配置

- `GET /api/v1/admin/settings` — 查看当前生效的所有运行时参数、`.env` 默认值、DB 覆盖项与来源（`db` / `env`；密钥字段自动脱敏）
- `PATCH /api/v1/admin/settings` — 热更新运行时参数（含 `publicApiKey`、`biliGatewayEnabled`、`biliGatewayToken`、轮询/采样/宽限窗口、封面缓存、Webhook、Gateway 节流与熔断、告警冷却/超时/前缀），传 `null` 可恢复单项默认值
- `DELETE /api/v1/admin/settings` / `DELETE /api/v1/admin/settings/:key` — 重置全部或单项覆盖配置为 `.env` 默认值

### 频道管理与轮询

- `POST /api/v1/admin/channels` — 新增或更新追踪频道（仅传 `uid` 时自动解析 `roomId`）
- `PATCH /api/v1/admin/channels/:uid` — 更新频道启用状态、昵称、标签或元数据
- `DELETE /api/v1/admin/channels/:uid` — 删除频道（附加 `?purgeSessions=1` 可同时清空历史场次）
- `POST /api/v1/admin/poll` — 手动触发一次轮询（可选 `?uid=<uid>`）
- `POST /api/v1/admin/import/danmakus` — 导入 Danmakus JSON 数据（单次最多 2000 条）

### Webhook 订阅

- `GET /api/v1/admin/webhooks` — 列出所有 Webhook 订阅及队列统计（自动脱敏 `authToken`）
- `POST /api/v1/admin/webhooks` — 创建或更新 Webhook 订阅
- `DELETE /api/v1/admin/webhooks/:id` — 删除 Webhook 订阅
- `POST /api/v1/admin/webhooks/deliveries/:id/retry` — 立即重试指定 `dead` / `retrying` 投递任务

### 远程报警渠道

- `GET /api/v1/admin/alerts/channels` — 列出所有远程报警渠道（敏感凭证脱敏）及环境变量 SMTP 回退状态
- `POST /api/v1/admin/alerts/channels` — 新增或按 `id` 幂等更新/替换报警渠道（支持 `onebot`、`smtp`、`webhook`）
- `PATCH /api/v1/admin/alerts/channels/:id` — 局部更新报警渠道名称、启用状态、订阅类别或配置（不支持跨 `type` 修改）
- `DELETE /api/v1/admin/alerts/channels/:id` — 删除指定报警渠道
- `POST /api/v1/admin/alerts/channels/:id/test` — 立即向指定渠道发送一条测试告警（绕过冷却限制）

### B 站扫码登录与认证管理

- `GET /api/v1/admin/bili/auth` — 查询当前 `BILI_AUTH_FILE` 登录态（`valid` / `expired` / `none` / `error`、昵称与 UID，不返回敏感 Cookie）
- `POST /api/v1/admin/bili/qr/generate` — 生成 B 站登录二维码，返回 `sessionId`、`url`、`qrDataUrl`（PNG Base64）、`qrSvg` 与有效期（默认 180 秒）
- `POST /api/v1/admin/bili/qr/:sessionId/poll` — 轮询扫码状态（`waiting` / `scanned` / `expired` / `confirmed`）；确认后自动校验凭据、写入 `BILI_AUTH_FILE` 并刷新 Gateway 登录态
- `DELETE /api/v1/admin/bili/qr/:sessionId` — 取消并清理指定的扫码会话

## Bili Gateway API

仅在 `BILI_GATEWAY_ENABLED=true` 时挂载，需携带请求头 `Authorization: Bearer <BILI_GATEWAY_TOKEN>`。

- `GET /api/bili/status` — 查询 Cookie 状态、熔断状态与剩余冷却时间（支持 `?refreshAuth=true`）
- `GET /api/bili/up/:uid/collections` — 获取 UP 主合集/系列列表
- `GET /api/bili/up/:uid/collections/:kind/:id/videos` — 获取指定 `season` / `series` 下的视频列表
- `GET /api/bili/up/:uid/videos` — 获取 UP 主投稿视频列表
- `GET /api/bili/search/videos` — 关键词搜索视频（`keyword`、`page`、`order=pubdate|totalrank|click`）
- `GET /api/bili/video/:bvid` — 获取视频详情（支持 `includeTags`、`includeReplies`、`replyPageSize`）
- `POST /api/bili/videos/availability` — 批量检测视频可访问性（去重后单次最多 50 个 BVID）

## Webhook 负载格式

创建订阅时 `format` 可选值：

- `generic`（默认）：发送完整的事件 JSON，包含 `service: "bili-live-tracker"` 以及 `event`、`eventMs`、`liveId`、`streamerUid`、`roomId`、`title`、`area`、`parentArea`、`coverUrl`、`startMs`、`stopMs`。
- `feishu`：飞书自定义机器人文本消息格式。
- `wecom` / `dingtalk`：企业微信 / 钉钉机器人文本消息格式。
