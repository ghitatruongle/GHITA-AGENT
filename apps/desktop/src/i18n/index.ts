// The desktop app keeps only the React adapter; dictionaries and translation
// behaviour live in @ghita/i18n (packages/i18n) so there is exactly one copy
// of the strings. See packages/i18n/src/locales/*.json.
export { I18nProvider, useTranslation } from './context';
export {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  isLocaleCode,
} from '@ghita/i18n';
export type { LocaleCode, TFunction, TranslationTree } from '@ghita/i18n';
export type { TranslationKeys } from '@ghita/i18n/generated';
