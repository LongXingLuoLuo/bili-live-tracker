# 环境变量与运行时配置

完整模板见项目根目录的 [`.env.example`](../.env.example)。所有标记为 **支持 API 热改** 的参数均可在服务运行期通过 `PATCH /api/v1/admin/settings` 动态修改并持久化到 SQLite，无需重启服务。

## 基础与追踪配置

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

## Bili Gateway 与告警配置（可选，默认关闭）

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

## 密钥文件与热更新优先级

- **Docker Secrets 支持**：敏感密钥（`ADMIN_API_TOKEN`、`PUBLIC_API_KEY`、`BILI_GATEWAY_TOKEN`、`ALERT_SMTP_PASS`）均支持对应的 `*_FILE` 环境变量，从挂载文件读取。
- **配置优先级**：数据库中的运行时覆盖项（`db`）优先于 `.env` 默认值（`env`）。可通过 `GET /api/v1/admin/settings` 查看每项参数的生效值与来源，通过 `DELETE /api/v1/admin/settings/:key` 恢复默认。
