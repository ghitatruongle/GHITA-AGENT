#!/usr/bin/env node
/**
 * Validates the JSON locale files — the job `scripts/check-i18n.mjs` used to do
 * by regex-parsing TypeScript, now done on real data.
 *
 * Checks, per locale:
 *   1. Same key set as the canonical `en.json` (missing + extra reported)
 *   2. Same `{{param}}` placeholder set as `en` for every key
 *   3. Every `app.version` is the `{{APP_VERSION}}` placeholder, never a literal
 *
 * Usage: node scripts/check-keys.mjs [--json]
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCALES_DIR = join(pkgRoot, 'src/locales');
const REFERENCE = 'en';
const LOCALES = ['en', 'vi', 'zh', 'ru', 'ja', 'ko'];
const VERSION_PLACEHOLDER = '{{APP_VERSION}}';

const load = (loc) => JSON.parse(readFileSync(join(LOCALES_DIR, `${loc}.json`), 'utf8'));

/** Flat map of dot path -> leaf value. */
function flatten(node, prefix = '', acc = new Map()) {
  if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) flatten(v, prefix ? `${prefix}.${k}` : k, acc);
  } else {
    acc.set(prefix, node);
  }
  return acc;
}

const placeholders = (value) => {
  const found = new Set();
  for (const m of String(value).matchAll(/\{\{(\w+)\}\}/g)) found.add(m[1]);
  return [...found].sort().join(',');
};

const reference = flatten(load(REFERENCE));
const errors = [];
const report = [];

for (const locale of LOCALES) {
  const flat = flatten(load(locale));
  const missing = [...reference.keys()].filter((k) => !flat.has(k)).sort();
  const extra = [...flat.keys()].filter((k) => !reference.has(k)).sort();

  let placeholderMismatches = 0;
  for (const [key, value] of flat) {
    if (!reference.has(key)) continue;
    const expected = placeholders(reference.get(key));
    const actual = placeholders(value);
    if (expected !== actual) {
      placeholderMismatches++;
      if (placeholderMismatches <= 5) {
        errors.push(`${locale}:${key} placeholders {${actual}} != en {${expected}}`);
      }
    }
  }

  const version = flat.get('app.version');
  if (version !== VERSION_PLACEHOLDER) {
    errors.push(`${locale}:app.version must be "${VERSION_PLACEHOLDER}" (got ${JSON.stringify(version)})`);
  }

  if (missing.length) {
    errors.push(`${locale}: missing ${missing.length} key(s) — ${missing.slice(0, 10).join(', ')}`);
  }
  if (extra.length) {
    errors.push(`${locale}: extra ${extra.length} key(s) — ${extra.slice(0, 10).join(', ')}`);
  }

  report.push({ locale, keys: flat.size, missing: missing.length, extra: extra.length, placeholderMismatches });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ok: errors.length === 0, report, errors }, null, 2));
} else {
  console.log(`Reference (${REFERENCE}): ${reference.size} keys\n`);
  for (const row of report) {
    const status = row.missing === 0 && row.extra === 0 && row.placeholderMismatches === 0 ? 'OK  ' : 'FAIL';
    console.log(
      `${status} ${row.locale}: ${row.keys} keys` +
        (row.missing ? `, missing ${row.missing}` : '') +
        (row.extra ? `, extra ${row.extra}` : '') +
        (row.placeholderMismatches ? `, ${row.placeholderMismatches} placeholder mismatch(es)` : ''),
    );
  }
  if (errors.length) {
    console.error('\n❌ i18n key check FAILED:');
    for (const e of errors) console.error('  - ' + e);
  } else {
    console.log('\n✅ i18n key check OK — all locales match the reference form');
  }
}

process.exit(errors.length === 0 ? 0 : 1);
