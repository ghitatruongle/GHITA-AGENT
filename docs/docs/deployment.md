---
id: deployment
title: Deployment
sidebar_label: Deployment
sidebar_position: 1
---

# Deployment

## Desktop auto-update

Tauri config auto-update từ GitHub Releases:

```json
// src-tauri/tauri.conf.json
{
  "updater": {
    "active": true,
    "dialog": true,
    "endpoints": ["https://github.com/.../releases/latest/download/latest.json"]
  }
}
```

Build & publish:

```bash
pnpm build:desktop
pnpm tauri build --bundles appimage deb msi
gh release create v0.0.2-beta ./bundle/*
```

