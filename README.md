# <img src="./assets/icon.svg" width="32" height="32" align="absmiddle" alt="bili-live-tracker" /> bili-live-tracker

[![Release](https://img.shields.io/badge/Release-v0.1.0-2563EB)](./CHANGELOG.md)
[![License](https://img.shields.io/badge/License-MIT-22C55E)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Hono](https://img.shields.io/badge/Hono-4.x-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Docker](https://img.shields.io/badge/Docker-GHCR-2496ED?logo=docker&logoColor=white)](./Dockerfile)

轻量级 B 站（Bilibili）直播状态追踪服务，基于 **Node.js 24（内置 `node:sqlite`）+ TypeScript + Hono** 构建。

提供直播开播/改标题/下播轮询追踪、场次合并与断线宽限、SQLite 持久化、带重试队列的 Webhook 推送、Danmakus 历史场次导入，以及可选的只读反风控 Bilibili Gateway HTTP API。

## 核心特性

- **零外部数据库依赖**：直接使用 Node.js 24 原生 `node:sqlite`，开箱即用。
- **稳健的直播状态机**：支持批量 UID 轮询、开播/标题与分区变更/下播检测、短断线自动合并（`MERGE_WINDOW_MS`）、下播宽限（`OFFLINE_GRACE_MS`）以及定时在线人数/观看数采样。
- **可靠的 Webhook 投递**：持久化 Outbox 队列，支持指数退避重试、死信手动重试、下播时自动取消同一场次积压的 `live_update`，内置 `generic`、`feishu`、`wecom`、`dingtalk` 四种负载格式。
- **Danmakus 历史数据导入**：支持通过 CLI 脚本或 Admin API 幂等导入历史场次记录与标题变更历史。
- **可选 Bili Gateway**：默认关闭；开启后提供带串行节流、WBI 签名、熔断冷却与多渠道告警（支持通过 Admin API 远程热配置 SMTP、OneBot v11 / NapCat 与 Webhook）的只读 B 站接口代理，并附带终端二维码登录工具。

## 环境要求

- **Node.js >= 24.0.0**（依赖内置 `node:sqlite` 与 `process.loadEnvFile`）
- 或 **Docker + Docker Compose**

## 快速开始

### 本地运行

```bash
git clone <your-repo-url>
cd bili-live-tracker

cp .env.example .env
# 编辑 .env，至少设置强随机 ADMIN_API_TOKEN

npm ci
npm run dev
```

生产构建与启动：

```bash
npm run build
npm start
```

### Docker Compose 部署

`Dockerfile` 采用多阶段构建，可直接从源码构建并运行：

```bash
cp .env.example .env
# 编辑 .env，设置 ADMIN_API_TOKEN 等配置

docker compose up -d --build
```

默认仅监听宿主机 `127.0.0.1:8788`，数据目录挂载在 `./data`。

## 环境变量说明

完整模板见 [`.env.example`](./.env.example)。

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8788` | HTTP 服务端口 |
| `HOST` | `127.0.0.1` | HTTP 监听地址（Docker 中默认为 `0.0.0.0`） |
| `DATA_DIR` | `./data` | SQLite 数据库与本地封面存储目录 |
| `DB_PATH` | `${DATA_DIR}/tracker.db` | 可选，自定义 SQLite 文件路径 |
| `COVERS_DIR` | `${DATA_DIR}/covers` | 可选，自定义本地封面/头像缓存目录 |
| `ENV_FILE` | `.env` | 可选，指定外部 `.env` 配置文件路径 |
| `ADMIN_API_TOKEN` | *(空)* | **必填**，管理接口 Bearer Token（支持 `ADMIN_API_TOKEN_FILE` 从文件读取）；为空时所有 `/api/v1/admin/*` 返回 `503` |
| `PUBLIC_API_KEY` | *(空)* | 可选，公共查询接口鉴权密钥（支持 `PUBLIC_API_KEY_FILE` 及 API 热改/轮换）；为空时公开访问 |
| `DOWNLOAD_COVERS` | `false` | 是否将直播封面与头像缓存到本地 `COVERS_DIR`（支持 API 热改） |
| `POLL_INTERVAL_MS` | `45000` | 直播状态轮询间隔，毫秒（支持 API 热改） |
| `SAMPLE_INTERVAL_MS` | `180000` | 开播期间在线/观看数采样间隔，毫秒（支持 API 热改） |
| `MERGE_WINDOW_MS` | `600000` | 同一主播短时断线重开合并窗口，毫秒（支持 API 热改） |
| `OFFLINE_GRACE_MS` | `300000` | 判定下播前的宽限窗口，毫秒（支持 API 热改） |
| `BILI_HTTP_TIMEOUT_MS` | `8000` | 请求 B 站直播接口超时，毫秒（支持 API 热改） |
| `BILI_BATCH_DELAY_MS` | `500` | 批量查询直播状态分批间隔，毫秒（支持 API 热改） |
| `BILI_USER_AGENT` | *(Chrome 131 UA)* | 请求 B 站接口的 User-Agent（支持 API 热改） |
| `WEBHOOK_TIMEOUT_MS` | `10000` | 单次 Webhook 投递超时，毫秒（支持 API 热改） |
| `WEBHOOK_POLL_INTERVAL_MS` | `5000` | Webhook 队列轮询间隔，毫秒（支持 API 热改） |

### Bili Gateway 与告警（可选，默认关闭）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `BILI_GATEWAY_ENABLED` | `false` | 设为 `true` 启用 `/api/bili/*` 只读网关（支持 API 热开关） |
| `BILI_GATEWAY_TOKEN` | *(空)* | 启用网关时必填（支持 `BILI_GATEWAY_TOKEN_FILE` 及 API 热改/轮换），用于 `Authorization: Bearer` 鉴权 |
| `BILI_AUTH_FILE` | `${DATA_DIR}/bili-auth.json` | 扫码登录凭据存储路径 |
| `BILI_GATEWAY_MIN_DELAY_MS` | `3000` | 串行请求最小随机间隔，毫秒（支持 API 热改） |
| `BILI_GATEWAY_MAX_DELAY_MS` | `5000` | 串行请求最大随机间隔，毫秒（支持 API 热改） |
| `BILI_GATEWAY_TIMEOUT_MS` | `15000` | Gateway 请求 B 站超时，毫秒（支持 API 热改） |
| `BILI_GATEWAY_CIRCUIT_COOLDOWN_SEC` | `1800` | 触发风控后的熔断冷却时间，秒（支持 API 热改） |
| `ALERT_HTTP_TIMEOUT_MS` | `10000` | 告警 HTTP 推送超时，毫秒（支持 API 热改） |
| `ALERT_COOKIE_EXPIRED_COOLDOWN_MS` | `86400000` | Cookie 过期告警冷却时间，毫秒（支持 API 热改） |
| `ALERT_RISK_CONTROL_COOLDOWN_MS` | `10800000` | 风控告警冷却时间，毫秒（支持 API 热改） |
| `ALERT_MESSAGE_PREFIX` | `[bili-live-tracker]` | 告警消息前缀（支持 API 热改） |
| `ALERT_SMTP_*` | *(空)* | 遗留 SMTP 回退配置（支持 `ALERT_SMTP_PASS_FILE`；仅在未通过管理 API 配置任何远程报警渠道时生效） |

扫码登录与登录态检测：

```bash
# 终端生成二维码扫码登录，凭据写入 BILI_AUTH_FILE
npm run bili:login

# 检查当前登录态是否有效
npm run bili:auth-check
```

## HTTP API 一览

### 健康检查

- `GET /health` — 返回 SQLite 连通性、轮询器状态、Webhook 队列统计，以及（启用时的）Bili Gateway 状态。

### 公共查询 API（若配置 `PUBLIC_API_KEY` 需携带鉴权）

- `GET /api/v1/channels` — 获取频道列表、当前直播状态与场次统计摘要
- `GET /api/v1/channels/:uid/lives` — 查询某主播历史/当前场次（支持 `date=YYYY-MM-DD`、`q`、`limit`、`includeShort`、`includeActive`）
- `GET /api/v1/channels/:uid/lives/:liveId` — 获取单场直播详情及采样时间线
- `GET /covers/:fileName` — 读取本地缓存的封面/头像文件

### 管理 API（需 `Authorization: Bearer <ADMIN_API_TOKEN>`）

- `GET /api/v1/admin/settings` — 查看当前生效的所有运行时参数、`.env` 默认值、DB 覆盖项与来源（`db` / `env`；密钥字段自动脱敏）
- `PATCH /api/v1/admin/settings` — 热更新运行时参数（含 `publicApiKey`、`biliGatewayEnabled`、`biliGatewayToken`、轮询/采样/宽限窗口、封面缓存、Webhook、Gateway 节流与熔断、告警冷却/超时/前缀），传 `null` 可恢复单项默认值
- `DELETE /api/v1/admin/settings` / `DELETE /api/v1/admin/settings/:key` — 重置全部或单项覆盖配置为 `.env` 默认值
- `POST /api/v1/admin/channels` — 新增或更新追踪频道（仅传 `uid` 时自动解析 `roomId`）
- `PATCH /api/v1/admin/channels/:uid` — 更新频道启用状态、昵称、标签或元数据
- `DELETE /api/v1/admin/channels/:uid` — 删除频道（附加 `?purgeSessions=1` 可同时清空历史场次）
- `GET /api/v1/admin/webhooks` — 列出所有 Webhook 订阅及队列统计（自动脱敏 `authToken`）
- `POST /api/v1/admin/webhooks` — 创建或更新 Webhook 订阅
- `DELETE /api/v1/admin/webhooks/:id` — 删除 Webhook 订阅
- `POST /api/v1/admin/webhooks/deliveries/:id/retry` — 立即重试指定 `dead` / `retrying` 投递任务
- `POST /api/v1/admin/poll` — 手动触发一次轮询（可选 `?uid=<uid>`）
- `POST /api/v1/admin/import/danmakus` — 导入 Danmakus JSON 数据（单次最多 2000 条）
- `GET /api/v1/admin/alerts/channels` — 列出所有远程报警渠道（敏感凭证脱敏）及环境变量 SMTP 回退状态
- `POST /api/v1/admin/alerts/channels` — 新增或按 `id` 幂等更新/替换报警渠道（支持 `onebot`、`smtp`、`webhook`）
- `PATCH /api/v1/admin/alerts/channels/:id` — 局部更新报警渠道名称、启用状态、订阅类别或配置（不支持跨 `type` 修改）
- `DELETE /api/v1/admin/alerts/channels/:id` — 删除指定报警渠道
- `POST /api/v1/admin/alerts/channels/:id/test` — 立即向指定渠道发送一条测试告警（绕过冷却限制）

### Bili Gateway API（仅 `BILI_GATEWAY_ENABLED=true` 时挂载，需 `Authorization: Bearer <BILI_GATEWAY_TOKEN>`）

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

## 远程报警渠道（支持 OneBot / NapCat、SMTP、Webhook）

Bili Gateway 告警（`cookie_expired`、`risk_control`）支持通过 Admin API 远程持久化配置与实时热生效，无需重启服务：

- **`onebot`（兼容 NapCat / OneBot v11 HTTP）**：支持私聊（`targetType: "private"`，调用 `/send_private_msg`）与群聊（`targetType: "group"`，调用 `/send_group_msg`），可选 `accessToken`（以 `Authorization: Bearer` 发送）。
- **`smtp`**：远程配置 SMTP 服务器、端口、TLS、账号密码与收发件人（`to` 支持逗号分隔多个邮箱）。
- **`webhook`**：支持 `generic`、`feishu`、`wecom`、`dingtalk` 格式及可选 `authToken`。
- **回退与冷却规则**：数据库无任何远程报警渠道时自动回退至 `.env` 的 `ALERT_SMTP_*`；一旦在远程配置了渠道（包括禁用状态），即由远程配置接管。各渠道按类别独立冷却防刷屏，`/test` 试发接口不受冷却限制。

NapCat 群聊报警配置与测试示例：

```bash
# 新增或更新 NapCat 群聊报警渠道（私聊将 targetType 设为 "private"、targetId 设为 QQ 号）
curl -X POST http://127.0.0.1:8788/api/v1/admin/alerts/channels \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "napcat-ops-group",
    "name": "NapCat 运维群",
    "type": "onebot",
    "categories": ["cookie_expired", "risk_control"],
    "enabled": true,
    "config": {
      "apiUrl": "http://127.0.0.1:3000",
      "accessToken": "your_napcat_http_token",
      "targetType": "group",
      "targetId": "123456789"
    }
  }'

# 立即发送测试消息验证连通性
curl -X POST http://127.0.0.1:8788/api/v1/admin/alerts/channels/napcat-ops-group/test \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>"
```

## Danmakus 历史导入（CLI）

```bash
npm run import:danmakus -- --input <path-to-json-or-dir>
```

## 开发与测试

```bash
npm run typecheck   # TypeScript 类型检查
npm test            # 运行 Vitest 单元测试
npm run build       # 构建生产产物到 dist/
```

## License

[MIT](./LICENSE)
