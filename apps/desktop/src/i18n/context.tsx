// The desktop app keeps only the React adapter. Dictionaries live in
// @ghita/i18n (packages/i18n/src/locales/*.json) and the translation rules in
// packages/i18n/src/translator.ts — this file just wires them to React state.
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import {
  DEFAULT_LOCALE,
  isLocaleCode,
  loadDictionaries,
  translatorFor,
  type LocaleCode,
  type TFunction,
  type TranslationTree,
} from '@ghita/i18n';
import { APP_VERSION_LABEL } from '../constants/version';
import { useAppStore } from '../stores/appStore';

const I18nContext = createContext<{ t: TFunction; lang: LocaleCode }>({
  // Fallback used outside the provider (tests, error boundaries). Interpolates
  // `{{param}}` so the output is at least as informative as the real one.
  t: (key, params) => {
    if (!params) return key;
    return key.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
      const value = params[name];
      return value === undefined || value === null ? match : String(value);
    });
  },
  lang: DEFAULT_LOCALE,
});

// Built once per module load: the JSON is bundled, so there is nothing to fetch
// and no reason to rebuild the trees when the language changes.
const DICTIONARIES: Record<LocaleCode, TranslationTree> = loadDictionaries(APP_VERSION_LABEL);

export function I18nProvider({ children }: { children: ReactNode }) {
  const language = useAppStore((s) => s.language);

  const value = useMemo(() => {
    const locale: LocaleCode = isLocaleCode(language) ? language : DEFAULT_LOCALE;
    return { t: translatorFor(locale, DICTIONARIES), lang: locale };
  }, [language]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useTranslation() {
  return useContext(I18nContext);
}
