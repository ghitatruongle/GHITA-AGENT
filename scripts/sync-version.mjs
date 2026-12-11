#!/usr/bin/env node
/**
 * Sync / check monorepo package versions.
 *
 *   node scripts/sync-version.mjs            # sync root package version everywhere
 *   node scripts/sync-version.mjs --check    # fail if drift
 *   node scripts/sync-version.mjs --set 0.3.6
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const setIdx = args.indexOf('--set');
const rootPackagePath = join(root, 'package.json');
const rootPackage = JSON.parse(readFileSync(rootPackagePath, 'utf8'));
const TARGET = setIdx >= 0 ? args[setIdx + 1] : rootPackage.version;

if (!TARGET || !/^\d+\.\d+\.\d+([.-].+)?$/.test(TARGET)) {
  console.error(`Invalid version: ${TARGET}`);
  process.exit(2);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, data) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function collectPackageJsons() {
  const paths = [rootPackagePath];
  for (const dir of ['packages', 'apps']) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const p = join(base, name.name, 'package.json');
      if (existsSync(p)) paths.push(p);
    }
  }
  const docsPackage = join(root, 'docs', 'package.json');
  if (existsSync(docsPackage)) paths.push(docsPackage);
  return paths;
}

function updateTextVersion(relativePath, replacements) {
  const full = join(root, relativePath);
  if (!existsSync(full)) return;

  const source = readFileSync(full, 'utf8');
  let next = source;
  for (const { pattern, replacement, label, all = false, optional = false } of replacements) {
    const effectivePattern = all
      ? new RegExp(
          pattern.source,
          pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
        )
      : pattern;
    const matches = all
      ? [...next.matchAll(effectivePattern)]
      : [next.match(effectivePattern)].filter(Boolean);
    if (matches.length === 0) {
      // `optional`: entry không có trong lockfile này (vd ghita-coding-agent
      // không nằm trong crates/Cargo.lock) — không phải drift.
      if (!optional) drifts.push(`${relativePath}: missing ${label}`);
      continue;
    }

    for (const match of matches) {
      const current = match[1];
      if (current !== String(replacement)) {
        drifts.push(`${relativePath} ${label}: ${current} != ${replacement}`);
      }
    }
    next = next.replace(effectivePattern, (whole, current) =>
      whole.replace(current, String(replacement)),
    );
  }

  if (!checkOnly && next !== source) writeFileSync(full, next, 'utf8');
}

const drifts = [];
const packageJsons = collectPackageJsons();

for (const p of packageJsons) {
  const data = readJson(p);
  if (data.version !== TARGET) {
    drifts.push(`${p}: ${data.version} != ${TARGET}`);
    if (!checkOnly) {
      data.version = TARGET;
      writeJson(p, data);
    }
  }
}

const manifestPath = join(root, '.release-please-manifest.json');
if (existsSync(manifestPath)) {
  const manifest = readJson(manifestPath);
  if (manifest['.'] !== TARGET) {
    drifts.push(`.release-please-manifest.json: ${manifest['.']} != ${TARGET}`);
    if (!checkOnly) {
      manifest['.'] = TARGET;
      writeJson(manifestPath, manifest);
    }
  }
}

const [major, minor, patch] = TARGET.split(/[.-]/).slice(0, 3).map(Number);
// Android versionCode / iOS CURRENT_PROJECT_VERSION must be >= 1 (0 is an
// invalid build number), so 0.x.y-style versions still produce a valid one.
const nativeBuildNumber = Math.max(1, major * 1_000_000 + minor * 1_000 + patch);
// MSI (WiX) chỉ nhận version SỐ `major.minor.patch[.build]`; hậu tố chu kỳ
// như `-alpha` bị từ chối: "optional pre-release identifier in app version
// must be numeric-only". Vì vậy wix.version phải suy ra từ TARGET, không
// được để Tauri tự lấy Config::version.
const msiVersion = `${major}.${minor}.${patch}`;

const tauriConfigPath = join(root, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json');
if (existsSync(tauriConfigPath)) {
  const tauriConfig = readJson(tauriConfigPath);
  let dirty = false;
  // Tauri bundle version là số thuần (major.minor.patch): hậu tố chu kỳ như
  // -beta chỉ nằm ở nhãn hiển thị (APP_VERSION), không vào đây — MSI/WiX và
  // updater đều suy ra từ phần số. check-version-sync.mjs kiểm cùng quy tắc.
  const tauriVersion = `${major}.${minor}.${patch}`;
  if (tauriConfig.version !== tauriVersion) {
    drifts.push(
      `apps/desktop/src-tauri/tauri.conf.json: ${tauriConfig.version} != ${tauriVersion} (numeric)`,
    );
    tauriConfig.version = tauriVersion;
    dirty = true;
  }
  const wix = tauriConfig.bundle?.windows?.wix;
  if (wix && wix.version !== msiVersion) {
    drifts.push(
      `apps/desktop/src-tauri/tauri.conf.json wix.version: ${wix.version} != ${msiVersion}`,
    );
    wix.version = msiVersion;
    dirty = true;
  }
  if (!checkOnly && dirty) writeJson(tauriConfigPath, tauriConfig);
}

updateTextVersion('crates/Cargo.toml', [
  {
    pattern: /^version\s*=\s*"([^"]+)"/m,
    replacement: TARGET,
    label: 'workspace.package version',
  },
]);
updateTextVersion('apps/desktop/src-tauri/Cargo.toml', [
  {
    pattern: /^version\s*=\s*"([^"]+)"/m,
    replacement: TARGET,
    label: 'package version',
  },
]);
const cratesWorkspaceToml = join(root, 'crates', 'Cargo.toml');
let workspaceMembers = [];
if (existsSync(cratesWorkspaceToml)) {
  workspaceMembers = [
    ...readFileSync(cratesWorkspaceToml, 'utf8').matchAll(/members\s*=\s*\[([^\]]+)\]/g),
  ].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((n) => n[1]));
}

// Cả hai lockfile đều phải khớp: crates/Cargo.lock (workspace) và
// apps/desktop/src-tauri/Cargo.lock (binary gộp crate qua path dependency).
// Thiếu ghita-<member> trong lock src-tauri làm `cargo --locked` fail trên CI
// (v0.0.2-alpha: ghita-pty kẹt 0.0.1).
const lockTargets = ['crates/Cargo.lock', 'apps/desktop/src-tauri/Cargo.lock'];
for (const lockPath of lockTargets) {
  const inCratesLock = lockPath === 'crates/Cargo.lock';
  const replacements = [
    {
      pattern: /(?<=\[\[package\]\]\r?\nname = "ghita-coding-agent"\r?\nversion = ")([^"]+)/,
      replacement: TARGET,
      label: 'coding-agent version',
      // ghita-coding-agent là crate binary ở src-tauri, không có trong
      // workspace crates.
      optional: inCratesLock,
    },
    ...workspaceMembers.map((name) => ({
      pattern: new RegExp(
        `(?<=\\[\\[package\\]\\]\\r?\\nname = "ghita-${name}"\\r?\\nversion = ")([^"]+)`,
      ),
      replacement: TARGET,
      label: `${name} version`,
      // Một crate chỉ được src-tauri phụ thuộc nếu nó là dependency thật —
      // ngược lại nó chỉ có mặt trong crates/Cargo.lock.
      optional: !inCratesLock,
    })),
  ];
  updateTextVersion(lockPath, replacements);
}
updateTextVersion('apps/mobile/android/app/build.gradle', [
  {
    pattern: /versionCode\s+(\d+)/,
    replacement: nativeBuildNumber,
    label: 'versionCode',
  },
  {
    pattern: /versionName\s+"([^"]+)"/,
    replacement: TARGET,
    label: 'versionName',
  },
]);
updateTextVersion('apps/mobile/ios/GhitaMobile.xcodeproj/project.pbxproj', [
  {
    pattern: /CURRENT_PROJECT_VERSION = ([^;]+);/,
    replacement: nativeBuildNumber,
    label: 'CURRENT_PROJECT_VERSION',
    all: true,
  },
  {
    pattern: /MARKETING_VERSION = ([^;]+);/,
    replacement: TARGET,
    label: 'MARKETING_VERSION',
    all: true,
  },
]);
updateTextVersion('snap/snapcraft.yaml', [
  {
    pattern: /^version:\s*['"]?([^'"\r\n]+)['"]?/m,
    replacement: TARGET,
    label: 'snap version',
  },
]);
// ── Nhãn hiển thị (splash/i18n) ─────────────────────────────────────────────
// H1.1 chuyển UI sang nguồn duy nhất `APP_VERSION` (có thể mang hậu tố chu kỳ
// như `0.0.1-beta`). Nhãn hiển thị ĐÚNG khi:
//   - có dạng import `version: APP_VERSION_LABEL` (giá trị do constants quyết),
//   - hoặc chuỗi literal `v<VERSION>`/`v<VERSION>-<hậu tố>` (vd v0.0.1-beta).
// Sync mode chỉ can thiệp khi nhãn LẠC HẬU (không bắt đầu bằng VERSION, như
// v0.0.0) — không bao giờ cắt hậu tố chu kỳ của nhãn đúng.
function checkDisplayLabel(relativePath, pattern, label) {
  const full = join(root, relativePath);
  if (!existsSync(full)) return;
  const source = readFileSync(full, 'utf8');
  const matches = [...source.matchAll(pattern)];
  if (matches.length === 0) {
    drifts.push(`${relativePath}: missing ${label}`);
    return;
  }
  for (const match of matches) {
    const current = match[1];
    const ok = current === TARGET || current.startsWith(`${TARGET}-`);
    if (!ok) {
      drifts.push(`${relativePath} ${label}: ${current} != ${TARGET} (+/- hậu tố chu kỳ)`);
      if (!checkOnly) {
        const next = source.replace(match[0], match[0].replace(current, TARGET));
        writeFileSync(full, next, 'utf8');
      }
    }
  }
}

// splash.html: `<div class="version">v…</div>` — hoặc đã import-free (literal),
// hoặc chỉ là tĩnh; giá trị phải là VERSION hoặc VERSION-hậu_tố.
checkDisplayLabel(
  'apps/desktop/public/splash.html',
  /<div class="version">v([^<]+)<\/div>/g,
  'splash html version',
);

// i18n: kể từ khi gộp về packages/i18n (JSON), app.version trong 6 locale
// LUÔN là placeholder {{APP_VERSION}} — context.tsx tiêm APP_VERSION_LABEL
// lúc load. Không còn chuỗi version cứng nào để đồng bộ tại đây; chỉ kiểm
// tra placeholder còn nguyên để drift do sửa tay bị chặn ngay ở sync.
for (const lang of ['en', 'vi', 'zh', 'ja', 'ko', 'ru']) {
  const i18nPath = `packages/i18n/src/locales/${lang}.json`;
  const full = join(root, i18nPath);
  if (!existsSync(full)) {
    drifts.push(`${i18nPath}: missing file`);
    continue;
  }
  const dict = readJson(full);
  if (dict?.app?.version !== '{{APP_VERSION}}') {
    drifts.push(
      `${i18nPath}: app.version must stay "{{APP_VERSION}}" (got ${JSON.stringify(dict?.app?.version)})`,
    );
  }
}

const versionConstantFiles = [];
const packagesRoot = join(root, 'packages');
for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const indexPath = join('packages', entry.name, 'src', 'index.ts');
  if (existsSync(join(root, indexPath))) versionConstantFiles.push(indexPath);
}
versionConstantFiles.push(
  'packages/shared/src/constants.ts',
  'packages/skills/src/types.ts',
  // UI hiển thị version (H1.1): splash.html + i18n + tauri.conf.json đều suy
  // ra từ hằng này, nên nó phải được bump cùng lúc — trước đây thiếu tên ở
  // đây nên working tree kẹt 0.0.1 sau `--set`.
  'apps/desktop/src/constants/version.ts',
);

for (const file of versionConstantFiles) {
  const full = join(root, file);
  if (!existsSync(full)) continue;
  const source = readFileSync(full, 'utf8');
  const pattern = /((?:APP|[A-Z][A-Z_]*)_VERSION\s*=\s*['"])([^'"]+)(['"])/g;
  let found = false;
  const next = source.replace(pattern, (whole, prefix, current, suffix) => {
    found = true;
    if (current === TARGET) return whole;
    drifts.push(`${file}: ${current} != ${TARGET}`);
    return `${prefix}${TARGET}${suffix}`;
  });
  if (found && !checkOnly && next !== source) writeFileSync(full, next, 'utf8');
}

if (checkOnly) {
  if (drifts.length) {
    console.error('Version drift detected:');
    for (const d of drifts) console.error(' -', d);
    process.exit(1);
  }
  console.info(`OK: all checked versions are ${TARGET}`);
  process.exit(0);
}

console.info(`Synced version -> ${TARGET}`);
if (drifts.length) {
  console.info(`Updated ${drifts.length} locations.`);
} else {
  console.info('Already in sync.');
}
