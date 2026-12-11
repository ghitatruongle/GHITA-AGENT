---
id: configuration
title: Configuration
sidebar_label: Configuration
sidebar_position: 3
---

# Configuration

GHITA đọc config từ nhiều nguồn (priority cao → thấp):

1. Environment variables (`GHITA_*`)
2. `~/.ghita-coding-agent.json` — đường dẫn đầy đủ: `$GHITA_DATA_DIR/.ghita-coding-agent.json` (Tauri backend đặt `GHITA_DATA_DIR`; fallback = thư mục home)
3. Defaults

## File structure

```json
// ~/.ghita-coding-agent.json
{
  "version": "0.0.2-beta",
  "providers": {
    "openai": {
      "apiKey": "${OPENAI_API_KEY}",
      "defaultModel": "gpt-4o",
      "enabled": true
    },
    "anthropic": {
      "apiKey": "${ANTHROPIC_API_KEY}",
      "defaultModel": "claude-3-5-sonnet"
    }
  },
  "agents": {
    "maxConcurrent": 4,
    "defaultTimeoutMs": 60000
  },
  "memory": {
    "maxEntries": 10000,
    "decayHalfLife": 7
  },
  "monitoring": {
    "enabled": true,
    "sentry": {
      "dsn": "${SENTRY_DSN}",
      "environment": "production"
    }
  },
  "quotas": {
    "free": {
      "tokenLimit": 100000,
      "window": "month"
    }
  }
}
```

## Environment variables

| Var                 | Mô tả                                              |
| ------------------- | -------------------------------------------------- |
| `GHITA_DATA_DIR`      | Thư mục chứa config (fallback: home dir)           |
| `GHITA_PORT`          | Cổng chạy sidecar/server                           |
| `GHITA_LAN_ENABLED`   | Bật chế độ LAN                                     |
| `GHITA_HEADLESS`      | Chạy nền, không UI (tương đương cờ `--headless`)   |
| `GHITA_SESSION_TOKEN` | Token xác thực phiên IPC                           |
| `GHITA_LIBERATE_PORTS`| Tự giải phóng cổng bị chiếm                        |
| `OPENAI_API_KEY`    | OpenAI key                                         |
| `ANTHROPIC_API_KEY` | Anthropic key                                      |
| `GOOGLE_API_KEY`    | Google AI key                                      |
| `SENTRY_DSN`        | Sentry DSN                                         |
