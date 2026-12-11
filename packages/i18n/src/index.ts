// @ghita/i18n -- Public API
//
// Single source of truth for Ghita Agent UI strings:
//   packages/i18n/src/locales/<code>.json   (data)
//   packages/i18n/src/{translator,loader}.ts (behaviour)
// The desktop app keeps only a React adapter around `translatorFor`.

export {
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  APP_VERSION_PLACEHOLDER,
  isLocaleCode,
} from './types.js';
export type { LocaleCode, TFunction, TranslationNode, TranslationTree } from './types.js';

export {
  createTranslator,
  fallbackChain,
  interpolate,
  resolvePath,
  withVersion,
} from './translator.js';
export type { TranslatorOptions } from './translator.js';

export { loadDictionaries, rawDictionaries, translatorFor } from './loader.js';

export const I18N_VERSION = '0.0.2-beta';
