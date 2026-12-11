# `@ghita/i18n`

The single source of truth for the desktop UI's translations.

## Layout

- `src/locales/<locale>.json` — canonical dictionaries (`en` is the shape/type source).
- `src/generated.ts` — generated `TranslationKeys` and dot-path `TranslationKey` types; do not edit manually.
- `src/translator.ts` — nested-key lookup, locale fallback, plural selection, and `{{param}}` interpolation.
- `src/loader.ts` — statically imports all locale JSON so Vite bundles them into the desktop renderer; injects the version label at startup.
- `apps/desktop/src/i18n/` — React adapter only; no locale dictionary copies.

Adding a translation key means adding it to every locale JSON. Adding a locale requires adding its JSON, `LocaleCode`/`SUPPORTED_LOCALES`, the loader import/map, `gen-types.mjs` locale list, and the desktop `LANGUAGE_OPTIONS`.

## Commands

```sh
pnpm --filter @ghita/i18n gen:types
pnpm --filter @ghita/i18n check:keys
pnpm --filter @ghita/i18n test
pnpm --filter @ghita/i18n build
pnpm i18n:check
```

`check:keys` verifies key parity, interpolation placeholder parity, and that `app.version` remains `{{APP_VERSION}}`. `gen:types --check` detects stale generated types.
