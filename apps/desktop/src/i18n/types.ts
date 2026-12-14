// Locale codes and the `TranslationKeys` shape now come from @ghita/i18n.
// The dictionary itself is JSON (packages/i18n/src/locales/*.json); the type is
// generated from the canonical English file by `pnpm --filter @ghita/i18n gen:types`.
export {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  isLocaleCode,
} from '@ghita/i18n';
export type { LocaleCode, TranslationKey, TranslationKeys } from '@ghita/i18n/generated';
