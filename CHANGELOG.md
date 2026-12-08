# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/lang/zh-CN/).

## [Unreleased]

## [0.2.1] - 2026-12-09

### Added
- Admin HTTP QR login endpoints (`GET /api/v1/admin/bili/auth`, `POST /api/v1/admin/bili/qr/generate`, `POST /api/v1/admin/bili/qr/:sessionId/poll`, `DELETE /api/v1/admin/bili/qr/:sessionId`) with PNG data URL / SVG QR output, credential verification, atomic persistence, and automatic Gateway auth refresh.

### Fixed
- Fixed Docker Compose `healthcheck` template interpolation of `${port}` by switching to string concatenation.

## [0.2.0] - 2026-12-08

### Added
- Runtime settings management API (`GET`/`PATCH`/`DELETE /api/v1/admin/settings`) backed by SQLite `app_settings` table for hot-updating polling, sampling, webhook, Bili Gateway, alert, and auth parameters without restarts.
- Externalized deployment configuration with `*_FILE` secret file support (Docker Secrets), `ENV_FILE` override, and configurable `docker-compose.yml` variables.
- Structured documentation under `docs/` (`docs/configuration.md`, `docs/api.md`, `docs/advanced.md`).

### Changed
- Streamlined `README.md` into a concise quick-start landing page with Docker-first onboarding, quick verification commands, and links to detailed docs.

## [0.1.0] - 2026-12-08

### Added
- Bilibili live stream polling tracker with session reconciliation, short-disconnect merge window, offline grace period, and periodic online/watched sampling.
- Built-in SQLite persistence powered by Node.js 24 `node:sqlite`.
- Resilient Webhook Outbox queue with exponential backoff retries, dead-letter manual retry, and `generic` / `feishu` / `wecom` / `dingtalk` payload formats.
- Multi-channel alert notifier (`smtp`, `onebot`, `webhook`) with SQLite `alert_channels` storage and Admin API management endpoints.
- Danmakus historical session importer via CLI and Admin API.
- Optional read-only anti-risk-control Bilibili Gateway HTTP API (`/api/bili/*`) with serialized throttling, WBI signing, circuit breaker, and terminal QR login CLI.
- Multi-stage `Dockerfile`, `docker-compose.yml`, and GitHub Actions CI/Release workflows.
