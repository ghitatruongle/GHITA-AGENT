// @ghita/i18n -- key resolution, pluralization and interpolation.
//
// This is the behaviour that used to live inline in
// `apps/desktop/src/i18n/context.tsx`. It is kept bit-for-bit compatible:
//   - dot-path lookup into nested dictionaries
//   - fallback chain: active locale -> en -> vi
//   - `{{param}}` interpolation (function replacer, so `$&` in values is safe)
//   - `Intl.PluralRules` selection when `params.count` is a number
//   - unknown keys fall back to the key itself, still interpolated

import {
  APP_VERSION_PLACEHOLDER,
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  type LocaleCode,
  type TFunction,
  type TranslationNode,
  type TranslationTree,
} from './types.js';

/** Escape a literal for use inside `new RegExp`. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function interpolate(template: string, params: Record<string, string | number>): string {
  return Object.entries(params).reduce(
    (str, [key, value]) =>
      str.replace(new RegExp(`\\{\\{${escapeRegExp(key)}\\}\\}`, 'g'), () => String(value)),
    template,
  );
}

/** Walk a dot path. Returns `undefined` for any missing hop. */
export function resolvePath(tree: TranslationTree, key: string): TranslationNode | undefined {
  let node: TranslationNode | undefined = tree;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[part];
    if (node === undefined) return undefined;
  }
  return node;
}

/**
 * Replace the build-time version placeholder with the real label.
 * Done once per dictionary load rather than per `t()` call.
 */
export function withVersion(tree: TranslationTree, version: string): TranslationTree {
  const walk = (node: TranslationNode): TranslationNode => {
    if (typeof node === 'string') {
      return node.includes(APP_VERSION_PLACEHOLDER)
        ? node.split(APP_VERSION_PLACEHOLDER).join(version)
        : node;
    }
    const out: Record<string, TranslationNode> = {};
    for (const [key, child] of Object.entries(node)) out[key] = walk(child);
    return out;
  };
  return walk(tree) as TranslationTree;
}

export interface TranslatorOptions {
  readonly locale: LocaleCode;
  /** Active dictionary first, then any fallbacks, in priority order. */
  readonly dictionaries: readonly TranslationTree[];
  readonly fallbackLocale?: LocaleCode;
}

/**
 * Build the `t()` function for one locale.
 *
 * `dictionaries` is ordered: the caller passes the active locale followed by
 * the fallbacks that should be consulted. Lookup stops at the first string.
 */
export function createTranslator(options: TranslatorOptions): TFunction {
  const { locale, dictionaries } = options;

  const lookup = (key: string): TranslationNode | undefined => {
    for (const dict of dictionaries) {
      const found = resolvePath(dict, key);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  return (key, params) => {
    let result: TranslationNode | undefined = lookup(key);

    if (result === undefined) {
      return params ? interpolate(key, params) : key;
    }

    if (params && typeof params.count === 'number' && typeof result === 'object') {
      const pluralRules = new Intl.PluralRules(locale);
      const pluralForm = pluralRules.select(params.count);
      // `zero` is an explicit override; most locales have no zero category.
      const pluralKey = params.count === 0 ? 'zero' : pluralForm;
      let pluralResult: TranslationNode | undefined = result[pluralKey];
      if (typeof pluralResult !== 'string') pluralResult = result['other'];
      if (typeof pluralResult === 'string') result = pluralResult;
    }

    if (typeof result !== 'string') return key;

    return params ? interpolate(result, params) : result;
  };
}

/** Default fallback order for a locale, skipping duplicates. */
export function fallbackChain(locale: LocaleCode): LocaleCode[] {
  const chain: LocaleCode[] = [locale];
  for (const candidate of [FALLBACK_LOCALE, DEFAULT_LOCALE] as const) {
    if (!chain.includes(candidate)) chain.push(candidate);
  }
  return chain;
}
