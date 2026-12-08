# <img src="./assets/icon.svg" width="32" height="32" align="absmiddle" alt="bili-live-tracker" /> bili-live-tracker

[![Release](https://img.shields.io/badge/Release-v0.2.1-2563EB)](./CHANGELOG.md)
[![License](https://img.shields.io/badge/License-MIT-22C55E)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](./docker-compose.yml)

轻量级 B 站（Bilibili）直播状态追踪服务，基于 **Node.js 24（内置 `node:sqlite`）+ TypeScript + Hono** 构建。

提供开播/改标题/下播轮询、场次合并与断线宽限、SQLite 持久化、带重试队列的 Webhook 推送、Danmakus 历史导入，以及可选的只读反风控 Bilibili Gateway API。

## 核心特性

- **零外部数据库依赖**：直接使用 Node.js 24 原生 `node:sqlite`，单容器/单进程开箱即用。
- **稳健的直播状态机**：支持批量 UID 轮询、开播/标题与分区变更/下播检测、短断线自动合并、下播宽限与在线人数采样。
- **可靠的 Webhook 投递**：持久化 Outbox 队列与指数退避重试，支持死信重试、下播自动取消积压更新，内置 `generic`、`feishu`、`wecom`、`dingtalk` 四种负载格式。
- **Danmakus 历史导入**：支持 CLI 与 Admin API 幂等导入历史场次与标题变更记录。
- **可选 Bili Gateway 与远程告警**：默认关闭；开启后提供串行节流、WBI 签名、风控熔断冷却与多渠道告警（OneBot / NapCat、SMTP、Webhook）的只读 B 站代理。

## 快速开始

### Docker Compose 部署（推荐）

```bash
git clone https://github.com/LongXingLuoLuo/bili-live-tracker.git
cd bili-live-tracker

cp .env.example .env
# 编辑 .env，至少设置强随机 ADMIN_API_TOKEN

docker compose up -d --build
```

默认仅监听宿主机 `127.0.0.1:8788`，数据持久化在 `./data`。

### 本地源码运行

前置要求：**Node.js >= 24.0.0**（依赖内置 `node:sqlite` 与 `process.loadEnvFile`）。

```bash
cp .env.example .env
# 编辑 .env，设置 ADMIN_API_TOKEN

npm ci
npm run dev      # 开发模式（热重载）
# 生产启动：npm run build && npm start
```

### 快速验证

服务启动后，添加首位追踪主播并查看状态：

```bash
# 添加主播（仅传 uid 会自动解析 roomId）
curl -X POST http://127.0.0.1:8788/api/v1/admin/channels \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"uid": "123456"}'

# 查看追踪列表与当前开播状态
curl http://127.0.0.1:8788/api/v1/channels
```

## 核心配置

完整模板见 [`.env.example`](./.env.example)，全部 29 项参数及运行时热更新说明见 [配置文档](./docs/configuration.md)。

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_API_TOKEN` | *(空)* | **必填**，管理接口 Bearer Token（支持 `*_FILE`）；为空时管理接口返回 `503` |
| `PORT` / `HOST` | `8788` / `127.0.0.1` | HTTP 监听端口与地址（Docker 中默认 `0.0.0.0`） |
| `DATA_DIR` | `./data` | SQLite 数据库与本地封面存储目录 |
| `PUBLIC_API_KEY` | *(空)* | 可选，公共查询接口鉴权密钥；为空时公开访问 |
| `BILI_GATEWAY_ENABLED` | `false` | 可选，设为 `true` 启用 `/api/bili/*` 只读网关（需配 `BILI_GATEWAY_TOKEN`） |

## API 概览

| 分组 | 路径前缀 | 鉴权方式 |
| --- | --- | --- |
| 健康检查 | `GET /health` | 无 |
| 公共查询 | `/api/v1/channels/*`、`/covers/*` | 可选 `PUBLIC_API_KEY` |
| 管理接口 | `/api/v1/admin/*` | `Authorization: Bearer <ADMIN_API_TOKEN>` |
| Bili Gateway（可选） | `/api/bili/*` | `Authorization: Bearer <BILI_GATEWAY_TOKEN>` |

## 文档导航

- [配置文档](./docs/configuration.md) — 完整环境变量说明、Docker Secrets 与 `/api/v1/admin/settings` 热更新
- [API 与 Webhook 参考](./docs/api.md) — 全部 HTTP 端点列表与 Webhook 负载格式
- [进阶功能指南](./docs/advanced.md) — Bili Gateway 扫码登录、NapCat/SMTP/Webhook 远程报警配置、Danmakus CLI 导入

## 开发与测试

```bash
npm run typecheck   # TypeScript 类型检查
npm test            # 运行 Vitest 单元测试
npm run build       # 构建生产产物到 dist/
```

## 安全提示与免责声明

- 请妥善保管 `ADMIN_API_TOKEN` 与扫码生成的 `bili-auth.json`，切勿提交至公开仓库。
- 请合理设置轮询间隔与网关节流参数，避免高频请求触发风控。本项目仅供学习与技术交流使用。

## License

[MIT](./LICENSE)
