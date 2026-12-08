# 进阶功能指南

## Bili Gateway 扫码登录与状态检测

启用 `BILI_GATEWAY_ENABLED=true` 后，支持通过 **Admin HTTP API**（推荐，便于网页/Bot 远程扫码）或 **内置 CLI** 完成扫码登录与状态检测：

### 方式一：Admin HTTP API 远程扫码

```bash
# 1. 生成二维码（返回 sessionId、url、qrDataUrl、qrSvg）
curl -X POST http://127.0.0.1:8788/api/v1/admin/bili/qr/generate \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>"

# 2. 轮询扫码状态（waiting / scanned / expired / confirmed）
curl -X POST http://127.0.0.1:8788/api/v1/admin/bili/qr/<sessionId>/poll \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>"

# 3. 查询当前登录态
curl http://127.0.0.1:8788/api/v1/admin/bili/auth \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>"
```

### 方式二：终端 CLI 扫码

```bash
# 源码环境：
npm run bili:login
npm run bili:auth-check

# Docker 镜像部署环境：
docker exec -it bili-live-tracker node dist/cli/bili-login.js
docker exec bili-live-tracker node dist/cli/bili-login.js --check
```

## 远程报警渠道（OneBot / NapCat、SMTP、Webhook）

Bili Gateway 告警（`cookie_expired`、`risk_control`）支持通过 Admin API 远程持久化配置与实时热生效，无需重启服务：

- **`onebot`（兼容 NapCat / OneBot v11 HTTP）**：支持私聊（`targetType: "private"`，调用 `/send_private_msg`）与群聊（`targetType: "group"`，调用 `/send_group_msg`），可选 `accessToken`（以 `Authorization: Bearer` 发送）。
- **`smtp`**：远程配置 SMTP 服务器、端口、TLS、账号密码与收发件人（`to` 支持逗号分隔多个邮箱）。
- **`webhook`**：支持 `generic`、`feishu`、`wecom`、`dingtalk` 格式及可选 `authToken`。
- **回退与冷却规则**：数据库无任何远程报警渠道时自动回退至 `.env` 的 `ALERT_SMTP_*`；一旦在远程配置了渠道（包括禁用状态），即由远程配置接管。各渠道按类别独立冷却防刷屏，`/test` 试发接口不受冷却限制。

### NapCat 群聊报警配置与测试示例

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

## Danmakus 历史数据导入（CLI）

除通过 `POST /api/v1/admin/import/danmakus` 接口导入外，也可以在本地直接批量导入 JSON 文件或目录（支持幂等重跑）：

```bash
npm run import:danmakus -- --input <path-to-json-or-dir>
```
