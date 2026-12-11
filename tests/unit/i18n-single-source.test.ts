// P0.5 guard: the dictionaries live in exactly one place.
//
// Why this exists: before v0.0.2-alpha the desktop app carried six ~700-line
// TypeScript dictionaries. They were the only copy, so the "single source of
// truth" was whatever the last editor touched. Moving them to
// packages/i18n/src/locales/*.json is only an improvement if a second copy
// cannot quietly reappear — hence these assertions.
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const localesDir = join(repoRoot, 'packages', 'i18n', 'src', 'locales');
const desktopI18n = join(repoRoot, 'apps', 'desktop', 'src', 'i18n');
const LOCALES = ['vi', 'en', 'zh', 'ru', 'ja', 'ko'];

describe('i18n single source of truth (P0.5)', () => {
  it('every locale exists as JSON in packages/i18n', () => {
    for (const locale of LOCALES) {
      expect(existsSync(join(localesDir, `${locale}.json`))).toBe(true);
    }
  });

  it('no TypeScript dictionary files remain in the desktop app', () => {
    for (const locale of LOCALES) {
      expect(existsSync(join(desktopI18n, `${locale}.ts`))).toBe(false);
    }
  });

  it('the desktop i18n dir holds only the React adapter', () => {
    const files = readdirSync(desktopI18n).filter((f) => /\.(ts|tsx)$/.test(f)).sort();
    expect(files).toEqual(['context.tsx', 'index.ts', 'types.ts']);
  });

  it('every locale file is valid JSON with the same top-level sections', () => {
    const sections = (locale: string): string[] =>
      Object.keys(JSON.parse(readFileSync(join(localesDir, `${locale}.json`), 'utf8'))).sort();

    const reference = sections('en');
    expect(reference.length).toBeGreaterThan(20);
    for (const locale of LOCALES) {
      expect(sections(locale)).toEqual(reference);
    }
  });

  it('desktop imports the dictionaries from @ghita/i18n, not a local copy', () => {
    const context = readFileSync(join(desktopI18n, 'context.tsx'), 'utf8');
    expect(context).toContain("from '@ghita/i18n'");
    expect(context).toContain('loadDictionaries(APP_VERSION_LABEL)');
    // No relative import of a sibling dictionary module.
    expect(context).not.toMatch(/from '\.\/(vi|en|zh|ru|ja|ko)'/);
  });
});
