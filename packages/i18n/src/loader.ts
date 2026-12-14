// @ghita/i18n -- dictionary loading.
//
// The six locale files are JSON data, imported statically so Vite/Rollup can
// bundle them (no network, no fs at runtime — the desktop renderer is a
// browser context). `withVersion` swaps the `{{APP_VERSION}}` placeholder for
// the caller-supplied label at load time.

import en from './locales/en.json' with { type: 'json' };
import vi from './locales/vi.json' with { type: 'json' };
import zh from './locales/zh.json' with { type: 'json' };
import ru from './locales/ru.json' with { type: 'json' };
import ja from './locales/ja.json' with { type: 'json' };
import ko from './locales/ko.json' with { type: 'json' };

import { createTranslator, fallbackChain, withVersion } from './translator.js';
import {
  DEFAULT_LOCALE,
  type LocaleCode,
  type TFunction,
  type TranslationTree,
} from './types.js';

const RAW_DICTIONARIES: Record<LocaleCode, TranslationTree> = {
  en: en as TranslationTree,
  vi: vi as TranslationTree,
  zh: zh as TranslationTree,
  ru: ru as TranslationTree,
  ja: ja as TranslationTree,
  ko: ko as TranslationTree,
};

/**
 * Build every dictionary with the version label applied.
 * Call once per version (i.e. once per app boot) and reuse the result.
 */
export function loadDictionaries(versionLabel: string): Record<LocaleCode, TranslationTree> {
  const out = {} as Record<LocaleCode, TranslationTree>;
  for (const [locale, tree] of Object.entries(RAW_DICTIONARIES) as [LocaleCode, TranslationTree][]) {
    out[locale] = withVersion(tree, versionLabel);
  }
  return out;
}

/** `t()` for one locale, with the standard fallback chain applied. */
export function translatorFor(
  locale: LocaleCode,
  dictionaries: Record<LocaleCode, TranslationTree>,
): TFunction {
  const chain = fallbackChain(locale);
  return createTranslator({
    locale,
    dictionaries: chain.map((code) => dictionaries[code] ?? dictionaries[DEFAULT_LOCALE]),
  });
}

/** Raw (placeholder-bearing) dictionaries — for scripts and key checks. */
export function rawDictionaries(): Record<LocaleCode, TranslationTree> {
  return RAW_DICTIONARIES;
}
