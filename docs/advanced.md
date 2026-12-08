# 进阶功能指南

## Bili Gateway 扫码登录与状态检测

启用 `BILI_GATEWAY_ENABLED=true` 后，可使用内置 CLI 工具在终端生成二维码扫码登录，或检测当前登录态是否有效：

```bash
# 终端生成二维码扫码登录，凭据写入 BILI_AUTH_FILE
npm run bili:login

# 检查当前登录态是否有效
npm run bili:auth-check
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
