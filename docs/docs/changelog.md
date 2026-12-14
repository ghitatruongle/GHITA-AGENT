---
id: changelog
title: Changelog
sidebar_label: Changelog
sidebar_position: 5
---

# Changelog

## 0.0.2 (current)

> Bản đầy đủ: [CHANGELOG.md](https://github.com/ghitatruongle/GHITA-AGENT/blob/main/CHANGELOG.md) ở gốc repo.

- Patch application now refuses to write outside the project directory: parent-directory escapes and symlink escapes are rejected before touching disk.
- Sandbox execution fails closed for commands requiring approval when the OS-level sandbox is unavailable, instead of running unsandboxed.
- Phone–desktop pairing seals auth tokens with v2 (PBKDF2-HMAC-SHA256 + AES-256-GCM); the mobile app still opens legacy v1 seals but warns to update the desktop app.
- The web-fetch tool re-validates the URL at every redirect hop (max 5): private/LAN hosts, loopback, and cloud metadata endpoints are blocked.
- AI provider requests now default to a 60-second timeout when none is configured.
- Chat responses are cached per provider and model, and a cached reply is reused only when that pair matches.
- The desktop installer bundles prebuilt Rust native modules, and the release pipeline audits them (present, hashed, loadable) before signing.
- Heavy features prefer prebuilt Rust modules (native-first) and fall back to JavaScript when a module is missing; two new Rust modules were added: task-based provider/model routing and the session orchestration core.
- The release gate now also runs RustSec auditing and cargo-deny license/ban checks before packaging.
- v0.0.2-beta (tag at 7e66ace5, ten follow-up CI-fix commits) is the freeze point for the official 0.0.2 release.

### Sprint 7 — UX & Automation (5 phases)

- **P32** — Error Monitoring (Sentry): grouping, perf tracing, alert rules (`@ghita/monitoring`)
- **P33** — Rate Limiting & Quotas: per-user limits, token tracking, overage billing (`@ghita/quotas`)
- **P34** — Security Audit: XSS/SQLi/command injection detection, CORS audit, key rotation (`@ghita/security`)
- **P35** — Documentation Site: Docusaurus setup với tutorials, API reference, contributing guide

### Sprint 6 — Performance & Reliability (4 phases)

- **P27** — Request Batching: gộp nhiều request cùng provider (`@ghita/ai-engine/batch`)
- **P28** — Load Balancer: round-robin/random/least-loaded giữa các key (`@ghita/ai-engine/loadbalancer`)
- **P29** — WebSocket Multiplexer: gộp channel qua 1 connection
- **P30** — Memory Compression: tier-based migration + summarization (`@ghita/memory/compression`)

### Earlier sprints

- **Sprint 1-2** — Foundation: shared types, agent orchestrator, skill registry
- **Sprint 3-4** — Knowledge layer: RAG, memory, guardrails
- **Sprint 5** — Marketplace & community

## 0.0.2

- Initial desktop app release
- 15+ LLM providers
- Basic memory + skills

## 0.0.1

- Proof of concept
- Single-provider chat
