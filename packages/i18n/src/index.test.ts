import { describe, expect, it } from 'vitest';

import {
  APP_VERSION_PLACEHOLDER,
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  SUPPORTED_LOCALES,
  createTranslator,
  fallbackChain,
  interpolate,
  isLocaleCode,
  loadDictionaries,
  rawDictionaries,
  resolvePath,
  translatorFor,
  withVersion,
} from './index.js';
import type { TranslationTree } from './types.js';

const tree = (value: unknown): TranslationTree => value as TranslationTree;

describe('interpolate', () => {
  it('replaces named placeholders', () => {
    expect(interpolate('Saved {{name}}', { name: 'a.ts' })).toBe('Saved a.ts');
  });

  it('treats regex metacharacters in values literally', () => {
    // `$&` in a replacement string means "the matched text"; a function
    // replacer keeps the value verbatim.
    expect(interpolate('{{a}}', { a: '$& $1 $$' })).toBe('$& $1 $$');
  });

  it('leaves unknown placeholders alone', () => {
    expect(interpolate('{{a}} {{b}}', { a: '1' })).toBe('1 {{b}}');
  });
});

describe('resolvePath', () => {
  const dict = tree({ a: { b: 'leaf' }, list: { one: 'x', other: 'y' } });

  it('walks nested keys', () => {
    expect(resolvePath(dict, 'a.b')).toBe('leaf');
  });

  it('returns undefined for missing hops and non-object nodes', () => {
    expect(resolvePath(dict, 'a.nope')).toBeUndefined();
    expect(resolvePath(dict, 'a.b.deeper')).toBeUndefined();
  });
});

describe('withVersion', () => {
  it('replaces the placeholder anywhere in the tree without mutating input', () => {
    const source = tree({ app: { version: APP_VERSION_PLACEHOLDER }, hard: 'v9.9.9' });
    const out = withVersion(source, 'v0.0.2-alpha');

    expect(resolvePath(out, 'app.version')).toBe('v0.0.2-alpha');
    expect(resolvePath(out, 'hard')).toBe('v9.9.9');
    expect(resolvePath(source, 'app.version')).toBe(APP_VERSION_PLACEHOLDER);
  });

  it('only rewrites strings that contain the placeholder', () => {
    const label = 'v10.20.30';
    const out = withVersion(tree({ keep: 'v1.0.0', swap: '{{APP_VERSION}}' }), label);
    expect(resolvePath(out, 'keep')).toBe('v1.0.0');
    expect(resolvePath(out, 'swap')).toBe(label);
  });
});

describe('createTranslator', () => {
  const primary = tree({
    greeting: 'Hello {{name}}',
    only: { here: 'primary' },
    items: { one: '{{count}} item', other: '{{count}} items' },
  });
  const fallback = tree({
    greeting: 'Xin chào {{name}}',
    only: { there: 'fallback' },
    items: { one: '{{count}} mục', other: '{{count}} mục' },
  });

  const t = createTranslator({ locale: 'en', dictionaries: [primary, fallback] });

  it('resolves and interpolates', () => {
    expect(t('greeting', { name: 'Ghita' })).toBe('Hello Ghita');
  });

  it('falls through to the next dictionary', () => {
    expect(t('only.there')).toBe('fallback');
  });

  it('returns the key for unknown paths and still interpolates', () => {
    expect(t('missing.key')).toBe('missing.key');
    expect(t('missing.key', { name: 'x' })).toBe('missing.key');
  });

  it('selects plural forms via Intl.PluralRules', () => {
    expect(t('items', { count: 1 })).toBe('1 item');
    expect(t('items', { count: 2 })).toBe('2 items');
  });

  it('does not pluralize when count is absent', () => {
    // An object leaf with no count has no string to return.
    expect(t('items')).toBe('items');
  });

  it('honours an explicit zero form', () => {
    const withZero = createTranslator({
      locale: 'en',
      dictionaries: [tree({ n: { zero: 'none', one: 'one', other: 'many' } })],
    });
    expect(withZero('n', { count: 0 })).toBe('none');
    expect(withZero('n', { count: 1 })).toBe('one');
    expect(withZero('n', { count: 5 })).toBe('many');
  });
});

describe('fallbackChain', () => {
  it('puts the active locale first and avoids duplicates', () => {
    expect(fallbackChain('vi')).toEqual(['vi', 'en']);
    expect(fallbackChain('en')).toEqual(['en', 'vi']);
    expect(fallbackChain('ja')).toEqual(['ja', 'en', 'vi']);
  });
});

describe('locales', () => {
  it('exposes a sane default and fallback', () => {
    expect(SUPPORTED_LOCALES).toContain(DEFAULT_LOCALE);
    expect(SUPPORTED_LOCALES).toContain(FALLBACK_LOCALE);
    expect(isLocaleCode(DEFAULT_LOCALE)).toBe(true);
    expect(isLocaleCode('de')).toBe(false);
  });

  it('ships a dictionary for every supported locale with the same key set', () => {
    const raw = rawDictionaries();
    const flat = (node: unknown, prefix = '', acc: string[] = []): string[] => {
      if (node !== null && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) flat(v, prefix ? `${prefix}.${k}` : k, acc);
      } else {
        acc.push(prefix);
      }
      return acc;
    };

    const reference = flat(raw.en).sort();
    expect(reference.length).toBeGreaterThan(500);

    for (const locale of SUPPORTED_LOCALES) {
      expect(flat(raw[locale]).sort()).toEqual(reference);
    }
  });

  it('keeps the version placeholder out of the loaded dictionaries', () => {
    const loaded = loadDictionaries('v0.0.2-alpha');
    for (const locale of SUPPORTED_LOCALES) {
      expect(resolvePath(loaded[locale], 'app.version')).toBe('v0.0.2-alpha');
    }
  });

  it('translates real UI keys in every locale', () => {
    const loaded = loadDictionaries('v0.0.2-alpha');
    for (const locale of SUPPORTED_LOCALES) {
      const t = translatorFor(locale, loaded);
      const label = t('common.save');
      expect(label).not.toBe('common.save');
      expect(label.length).toBeGreaterThan(0);
    }
  });
});
