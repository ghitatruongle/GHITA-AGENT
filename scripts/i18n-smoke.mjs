// Smoke test: verify all 6 locales have the same translation structure.
// Reads the JSON dictionaries from @ghita/i18n (single source of truth).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCALES_DIR = join(ROOT, 'packages/i18n/src/locales');
const LOCALES = ['en', 'vi', 'zh', 'ru', 'ja', 'ko'];
const NEW_NAMESPACES = ['notification', 'voice', 'monitoring', 'quota', 'codeGraph'];

const load = (loc) => JSON.parse(readFileSync(join(LOCALES_DIR, `${loc}.json`), 'utf8'));
const dictionaries = Object.fromEntries(LOCALES.map((l) => [l, load(l)]));

let totalStrings = 0;
let allOk = true;

for (const ns of NEW_NAMESPACES) {
  const enNs = dictionaries.en[ns];
  if (!enNs) {
    console.error(`❌ en missing namespace ${ns}`);
    allOk = false;
    continue;
  }
  const enKeys = Object.keys(enNs).sort();
  totalStrings += enKeys.length;

  for (const loc of LOCALES) {
    const locNs = dictionaries[loc][ns];
    if (!locNs) {
      console.error(`❌ ${loc} missing namespace ${ns}`);
      allOk = false;
      continue;
    }
    const locKeys = Object.keys(locNs).sort();
    const missing = enKeys.filter((k) => !locKeys.includes(k));
    if (missing.length > 0) {
      console.error(`❌ ${loc}.${ns} missing keys: ${missing.join(', ')}`);
      allOk = false;
    }
  }
}

if (allOk) {
  console.log(`✅ All ${LOCALES.length} locales × ${NEW_NAMESPACES.length} namespaces have complete translations`);
  console.log(`   ${totalStrings} strings × ${LOCALES.length} locales = ${totalStrings * LOCALES.length} translations`);
  console.log(`   Strings per namespace: ${Math.round(totalStrings / NEW_NAMESPACES.length)} avg`);
} else {
  process.exit(1);
}
