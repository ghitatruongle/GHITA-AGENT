/**
 * Canonical locale codes supported by the desktop app.
 *
 * Adding a language requires: a `locales/<code>.json` file, an entry in
 * `SUPPORTED_LOCALES` below, and an entry in `LANGUAGE_OPTIONS` in
 * `apps/desktop/src/views/SettingsView.tsx`.
 */
export type LocaleCode = 'vi' | 'en' | 'zh' | 'ru' | 'ja' | 'ko';

export const SUPPORTED_LOCALES: readonly LocaleCode[] = [
  'vi',
  'en',
  'zh',
  'ru',
  'ja',
  'ko',
] as const;

export const DEFAULT_LOCALE: LocaleCode = 'vi';

/** Fallback used before `vi` when a key is missing in the active locale. */
export const FALLBACK_LOCALE: LocaleCode = 'en';

export function isLocaleCode(value: unknown): value is LocaleCode {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * A translation node: either a leaf string (`{{param}}` placeholders allowed)
 * or a nested group of nodes. Plural leaves are objects keyed by
 * `Intl.PluralRules` categories.
 */
export type TranslationNode = string | { readonly [key: string]: TranslationNode };

export type TranslationTree = { readonly [key: string]: TranslationNode };

/**
 * The placeholder emitted by the extraction script in every `app.version`
 * slot. The provider swaps it for the runtime version label so the JSON
 * dictionaries never carry a hard-coded version number.
 */
export const APP_VERSION_PLACEHOLDER = '{{APP_VERSION}}';

export type TFunction = (key: string, params?: Record<string, string | number>) => string;
