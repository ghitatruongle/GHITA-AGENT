# 🗺️ Ghita Agent — Public Roadmap

> **Current version:** v0.0.2 (freeze từ v0.0.2-beta 2026-12-11; đang chốt phát hành chính thức)
> **Last updated:** 2026-11-24 — Chu kỳ v0.0.2-alpha: hấp thụ kiến trúc từ 6 dự án ít sao nhất trong `refer_project/` (PTY backend, sandbox v2, harness scoring 7 evidence states, StandardRequest + retry ladder, micro-batch stream, computer-use bridge) vào các thành phần sẵn có; review + debug toàn bộ code thay đổi (0 P0, 2 P1 đã fix, 8 P2 đã fix); gates xanh: typecheck 44/44, lint 43/43, knip 0, test 44/44, cargo 171/171 + 57/57

---

## ✅ Done — v0.0.2-alpha R1–R2 · S1–S4 (2026-11-24)

| Khu vực             | Nội dung                                                                                                                                                 | Trạng thái |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 🖥️ R1 PTY           | Crate `ghita-pty` (portable-pty 0.8) tách khỏi `terminal.rs`; kill-tree console-aware + chống PID reuse; napi addon; stream mode opt-in                  | ✅         |
| 🛡️ R2 Sandbox       | `SandboxBackend` trait + `SandboxError`; CAS 7 trạng thái; overlay-dir rollback; spawn race CREATE_SUSPENDED; `PIPE_DRAIN_DEADLINE` (treo 29.4s → 504ms) | ✅         |
| 📊 S1 Harness       | Điểm authored + validator ceiling; average tất định; consistency gate; privacy sanitizer; evals 7 EvidenceLevel                                          | ✅         |
| 🧠 S2 AI engine     | `StandardRequest` canonical; `AgentError` 11 mã; retry ladder; wire kimi/minimax/deepseek; TokenUsageTracker ALS; StreamObject 5 loại                    | ✅         |
| 🔭 S3 Observability | Micro-batch chat chunk + flush `done:true`; tool `choose` end-to-end                                                                                     | ✅         |
| 🖱️ S4 Computer use  | Sidecar bridge socket.io; pattern nut-js cho screen; hashcash PoW                                                                                        | ✅         |
| 🧪 Review + debug   | 0 P0 · 2 P1 (đã fix) · ~10 P2 (8 đã fix) · ~8 P3 (khuyến nghị); typecheck 44/44, lint 43/43, knip 0, test 44/44, cargo 171/171 + 57/57                   | ✅         |

> Nghiên cứu: `docs/plans/0.0.2-alpha/` (deep-dive 12 tài liệu cho 6 dự án: open-agent, node-pty, better-harness, nut-js, AgentEnv, ds2api).

---

---

## ✅ Done — v0.0.2-preview T1–T6 (2026-11-15)

| Khu vực       | Nội dung                                                                                                                                 | Trạng thái |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 🦀 T2 Patch   | Crate `ghita-patch`: engine diff V4A vendored từ codex @ rust-v0.169.0 (26 tests), napi addon, tool MCP `apply_patch` (GHITA_PATCH)      | ✅         |
| 🦀 T3 Sandbox | Enforcement::RestrictedToken + detect napi + TS bridge + smoke 4 case honest (supervised giữ mặc định — backlog R2 cho ACL thật)         | ✅         |
| 🦀 T4 Memory  | sqlite-vec 0.1.9 vào ghita-store (vec0, 6 tests) + hybrid search native-first trong packages/memory (271 tests) + embeddings opt-in      | ✅         |
| 🦀 T5 Engine  | Crate `ghita-engine` (rig-core 0.46.0, opt-in GHITA_ENGINE=native): ModelClient + RigAdapter + napi JSON + gateway fast-path (947 tests) | ✅         |
| 🧹 Nền tảng   | Baseline gates + disk-guard build-native + tree-sitter 0.27.2 + docs flags/3 chuyên đề                                                   | ✅         |

## ✅ Done — v0.0.1 chu kỳ chốt (2026-11-08)

| Khu vực      | Nội dung                                                                                                                | Trạng thái |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- | ---------- |
| 🔐 Bảo mật   | Xóa `screenshot-desktop` khỏi dependency tree → GHSA-mh99 ra khỏi allowlist; capture native (C# helper + Tauri command) | ✅         |
| 🔐 Bảo mật   | React Native 0.76 → 0.87.1; mobile jest 35/35                                                                           | ✅         |
| 🧱 Ổn định   | smoke-sidecar vào CI (quality-gates.yml) + WebView2 crashpad noise tắt trong dev                                        | ✅         |
| 🧩 MCP       | MCP server wire vào desktop sidecar (`mcp-handlers.mjs`, 15/15 tests, `McpToolsPanel` + `useMcp`)                       | ✅         |
| 🧩 Tính năng | Hooks events parity claude-code (+4 events); AI Page verbs (observe/act/extract) vào browser skills                     | ✅         |
| 🎨 UI        | 4 fx components react-bits (framer-motion) + `lib/motion.ts` chuẩn hóa + reduced-motion toàn cục                        | ✅         |
| 🦀 Rust hóa  | Fuzzy-matching cascade cho search-replace (pattern oh-my-pi) + design doc crates/store napi                             | ✅         |
| 🧹 Refer     | Sync 10 clone; crewai nghiên cứu nốt → xóa (686MB)                                                                      | ✅         |
| 📦 Installer | Gates + rebuild installer v0.0.1 + SHA-256 → Desktop                                                                    | ✅         |

---

## ✅ Done — v0.0.1 Beta (2026-11-04)

| Khu vực        | Nội dung                                                                                                                                                                                 | Trạng thái |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 🧲 Engine Crew | Timeout/task, retry trần kép, validate kickoff, usage metrics → UI                                                                                                                       | ✅         |
| 🧱 Block-graph | Validate input/output, UI hints, persist graph+version, no-fail-fast, retry per-node, secret redaction                                                                                   | ✅         |
| ✏️ Edit guard  | Tag hash `[path#TAG]`, stale recovery, checkpoint+rollback, ghi nguyên tử, PathPolicy                                                                                                    | ✅         |
| 🔁 Chạy bền    | Event log id+seq, gap-tolerant cursor, delta theo frame, reconnect grace, confirmation idempotent                                                                                        | ✅         |
| ➕ Nâng cao    | RPM, memory-tools, event bus, LLM guardrail, doom-loop gate, stop controller, compaction verify                                                                                          | ✅         |
| 🧪 Chất lượng  | Review 3 vòng (tĩnh 7 P1 + ~16 P2; vòng 3 debug runtime: 1 P1 + 5 P2 sửa hết) + ~20 scenario e2e; typecheck 44/44, lint 43/43, test 44/44 + root 702/702, cargo 0 lỗi, audit:policy pass | ✅         |
| 📦 Installer   | `Ghita-Agent-Setup-v0.0.1.exe` + SHA-256                                                                                                                                                 | ✅         |

---

## ✅ Done — v1.1.0 Release (2026-08-10)

| Khu vực        | Tính năng                                                                                                                                                                                                             | Trạng thái                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 📦 Release     | Installer v1.1.0 Windows NSIS `GHITA-CODING-AGENT-Setup-v1.1.0.exe` + SHA-256                                                                                                                                         | ✅ Published (tag `v1.1.0` pushed) |
| 🧪 Chất lượng  | **Zero-warning 100%** (typecheck/lint/knip/clippy 0 error 0 warning)                                                                                                                                                  | ✅                                 |
| 🧪 Chất lượng  | **Zero-bug verification xanh** (pnpm test 44/44, evals 79/100, smoke 4/4+4/4, bench, coverage T0/T1)                                                                                                                  | ✅                                 |
| 🧪 Chất lượng  | CR-019 release blocker fixed (shim stream/module exports)                                                                                                                                                             | ✅                                 |
| 🚀 Track 1–12  | Evals & MCP · Skills v2 · Plugins/marketplace · AI Engine/chat · Agents · Memory/RAG · Terminal/Browser · Native Rust (secscan/retrieval/codegraph napi) · Resource budgeting · Deep review · Bug fix · Quality gates | ✅                                 |
| 🚀 Track 13–14 | Release build & installer · Verification & publish (0 bug / 0 warning)                                                                                                                                                | ✅                                 |
| 📜 Tài liệu    | CHANGELOG [1.1.0] · README badge · registry `code-review-findings.md` (CR-001…CR-019)                                                                                                                                 | ✅                                 |

---

| Khu vực       | Tính năng                                                     | Trạng thái |
| ------------- | ------------------------------------------------------------- | ---------- |
| 🤖 AI Agentic | Antigravity edit-review gate (propose → diff → accept/reject) | ✅         |
| 🤖 AI Agentic | Multi-file edit queue + Accept All / Reject All               | ✅         |
| 🤖 AI Agentic | Edit checkpoints + undo (`.ghita/checkpoints/<runId>/`)       | ✅         |
| 🤖 AI Agentic | "Apply to file" on chat code blocks                           | ✅         |
| ✏️ Editor     | Quick File Open (Ctrl+Shift+P, fuzzy)                         | ✅         |
| ✏️ Editor     | Recent-files history (persisted)                              | ✅         |
| ✏️ Editor     | Editor status bar (cursor, selection, word count)             | ✅         |
| ✏️ Editor     | Auto-save (debounced, toggleable)                             | ✅         |
| ⌨️ Shortcuts  | Shortcuts overlay (press `?`)                                 | ✅         |
| 💬 Chat       | Export chat to Markdown                                       | ✅         |
| 💬 Chat       | Chat history cap (200 messages, RAM)                          | ✅         |
| ⚡ RAM        | LRU file cache (128 entries, never drops open tabs)           | ✅         |
| ⚡ RAM        | Low-RAM mode toggle (editor + terminal)                       | ✅         |
| 📦 Install    | One-command setup (setup.ps1 / setup.sh)                      | ✅         |
| 📦 Install    | `pnpm doctor` diagnostics                                     | ✅         |
| 🌐 i18n       | All new keys in 6 locales (en/vi/zh/ru/ja/ko)                 | ✅         |

## ✅ Done — v0.1.5 Trust Hardening (2026-07-22)

| Khu vực           | Tính năng                                 | Trạng thái |
| ----------------- | ----------------------------------------- | ---------- |
| 🔐 Integrity      | Unified version 0.1.5 across monorepo     | ✅         |
| 🧪 Coverage       | Honest tiered coverage gate               | ✅         |
| 🛡️ Security tests | Security unit blitz + deny-path tests     | ✅         |
| 🤖 Agents tests   | ReAct + AdvancedWorkflow regressions      | ✅         |
| 🧰 Toolchain      | pnpm 11.5.2 locked in packageManager + CI | ✅         |
| 📘 Docs           | Coverage policy + Core vs Incubating      | ✅         |
| 📦 Examples       | Runnable dry-run examples                 | ✅         |

> Non-goals deferred: marketplace production, MCP package, iOS App Store, Whisper STT.

---

## ✅ Done — v0.0.5 Official (2026-07-XX)

| Khu vực            | Tính năng                                                                                                  | Trạng thái |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | ---------- |
| 🧠 AI Engine       | Multi-provider (OpenAI, Anthropic, Google, Ollama, LiteLLM)                                                | ✅         |
| 🧠 AI Engine       | Adaptive Router — complexity-based model selection                                                         | ✅         |
| 🧠 AI Engine       | Cost Tracking & Budget Alerts                                                                              | ✅         |
| 🧠 AI Engine       | Tool Registry + Composio catalog (metadata-only; executable handlers require a live adapter + credentials) | ✅         |
| 🤖 Agents          | ReAct Runtime + DAG Flow Orchestrator                                                                      | ✅         |
| 🤖 Agents          | Sub-Agent Spawner (isolated context)                                                                       | ✅         |
| 🤖 Agents          | Agent Groups — specialized teams                                                                           | ✅         |
| 🎯 Skills          | Skill create/edit/run system                                                                               | ✅         |
| 🖥️ Computer Use    | mouse/keyboard/app automation (Tauri-native Rust)                                                          | ✅         |
| 🌐 Browser Control | Playwright + CloakBrowser stealth automation                                                               | ✅         |
| 📱 Mobile          | React Native Android app, remote pairing                                                                   | ✅         |
| 🔐 Security        | Pairing auth, CSP, input sanitization, CORS                                                                | ✅         |
| 📦 Build           | Turborepo + pnpm, CI/CD (Windows/Linux/macOS/Android)                                                      | ✅         |
| 🐳 Docker          | Multi-stage sidecar container                                                                              | ✅         |
| 🔔 Notification    | System with priority, channels, DND, history                                                               | ✅ v0.0.5  |
| 💰 Quota           | Rate Limiter + Usage Tracker + BudgetManager                                                               | ✅ v0.0.5  |
| 📊 Monitoring      | ErrorGrouper + AlertEngine + UsageTelemetry                                                                | ✅ v0.0.5  |
| 🧬 Code Graph      | AST parsing, knowledge graph, symbol search                                                                | ✅ v0.0.5  |
| 🎤 Voice           | Web Speech API STT, VAD, TTS support                                                                       | ✅ v0.0.5  |
| 🍎 iOS             | Ad-hoc build verified, App Store deferred to 0.0.6                                                         | ✅ v0.0.5  |
| 🛡️ Audit           | 44 findings (P1+P2+P3) all closed                                                                          | ✅ v0.0.5  |

---

## 🔜 In Progress — v0.0.6

| Tính năng                                                          | Target                 | ETA     |
| ------------------------------------------------------------------ | ---------------------- | ------- |
| Plugin Marketplace — install, uninstall, dependency resolution     | `packages/marketplace` | Q3 2026 |
| iOS App Store submission + TestFlight setup                        | `apps/mobile/ios`      | Q3 2026 |
| MCP Server Integration — Model Context Protocol                    | `packages/mcp`         | Q3 2026 |
| Voice improvements — Whisper STT (replace Web Speech API fallback) | `packages/voice`       | Q3 2026 |
| Monitoring v2 — Sentry DSN transport, real performance tracing     | `packages/monitoring`  | Q3 2026 |

---

## 📋 Planned — v0.2.0

| Tính năng                   | Mô tả                                                          | Ưu tiên  |
| --------------------------- | -------------------------------------------------------------- | -------- |
| **MCP Server Integration**  | Model Context Protocol — cho phép AI tools giao tiếp chuẩn hóa | 🔴 Cao   |
| **Offline Mode**            | Cache AI responses, sync queue khi mất mạng                    | 🔴 Cao   |
| **Extension SDK**           | Public API + example plugins cho bên thứ 3                     | 🔴 Cao   |
| **iOS Release**             | Build iOS app + App Store deployment                           | 🔴 Cao   |
| **BLE Fallback**            | Bluetooth Low Energy cho remote control khi không có WiFi      | 🟡 Trung |
| **Visual Regression Tests** | Playwright snapshot diff cho desktop UI                        | 🟡 Trung |
| **Storybook**               | UI component showcase cho desktop app                          | 🟡 Trung |
| **Project Wizard**          | Scaffolding template cho projects mới                          | 🟡 Trung |

---

## 🔮 Future — v0.3.0+

| Tính năng                             | Mô tả                                            |
| ------------------------------------- | ------------------------------------------------ |
| **Native Windows/macOS Code Signing** | Authenticode + notarize cho production releases  |
| **Auto-Update Channel**               | Stable/Beta/Canary release channels              |
| **SBOM Generation**                   | CycloneDX Software Bill of Materials mỗi release |
| **Performance Regression Gate**       | CI tự động cảnh báo nếu benchmark degrade >5%    |
| **Penetration Testing Program**       | Bug bounty + security audit                      |
| **Community Chat**                    | Discord/Slack server cho contributors            |
| **i18n Completion**                   | Full internationalization support                |
| **Desktop Linux Distribution**        | Snap/Flatpak packages                            |

---

## 🤝 Đóng góp

Xem [CONTRIBUTING.md](./CONTRIBUTING.md) để biết cách tham gia phát triển.

> **Lưu ý:** Roadmap này có thể thay đổi dựa trên phản hồi của cộng đồng và ưu tiên kinh doanh.
