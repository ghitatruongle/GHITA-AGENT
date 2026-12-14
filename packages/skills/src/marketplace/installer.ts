import { join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import type { SkillManifest, InstalledSkill } from './types.js';

/**
 * Một segment id hợp lệ: chữ/số và `-_.` ở giữa, không bắt đầu bằng
 * `.`/`-` và không kết thúc bằng `.`/`-` (tránh `.`, `..`, `x.` trên
 * Windows bị chuẩn hoá thành thư mục khác). Cùng tinh thần sanitize ở
 * hub-registry.ts (`replace(/[^a-zA-Z0-9._-]/g, '_')`) nhưng fail-closed:
 * id xấu bị từ chối thay vì bị đổi thành tên khác. SkillManifest hiện
 * không có schema khóa charset cho id nên giữ cả chữ hoa để không phá
 * id hợp lệ đang dùng.
 */
const SAFE_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9_]$/;
const SAFE_ID_SEGMENT_SINGLE = /^[A-Za-z0-9]$/;

/**
 * Kiểm tra id skill an toàn để dùng làm tên thư mục: đúng 1 segment
 * (id skill không có dạng scoped), theo SAFE_ID_SEGMENT. Chặn tuyệt đối
 * `../`, `a/b`, dấu tách đường dẫn `\`, ký tự điều khiển và id rỗng.
 */
function isSafeSkillId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    (SAFE_ID_SEGMENT_SINGLE.test(id) || SAFE_ID_SEGMENT.test(id)) &&
    !id.includes('..')
  );
}

/**
 * Nối `baseDir` với các segment đã-validate và khẳng định kết quả nằm
 * nghiêm ngặt bên trong `baseDir` (không phải chính baseDir, không thoát
 * ra ngoài bằng `..`/đường dẫn tuyệt đối). Ném lỗi nếu vi phạm — gọi tại
 * điểm nối đường dẫn trước mọi mkdir/rm/ghi file.
 */
function resolveInside(baseDir: string, ...segments: string[]): string {
  const base = resolve(baseDir);
  const target = resolve(base, ...segments);
  const rel = relative(base, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`Path escapes install directory: ${segments.join('/')}`);
  }
  return target;
}

export class SkillInstaller {
  private readonly installDir: string;

  constructor(options?: { installDir?: string }) {
    this.installDir = options?.installDir ?? join(homedir(), '.ghita', 'skills', 'installed');
  }

  async install(manifest: SkillManifest): Promise<InstalledSkill> {
    if (!isSafeSkillId(manifest.id)) {
      throw new Error(`Invalid skill id: ${manifest.id}`);
    }
    const skillDir = resolveInside(this.installDir, manifest.id);
    await mkdir(skillDir, { recursive: true });

    const installed: InstalledSkill = {
      ...manifest,
      installedAt: Date.now(),
      enabled: true,
      localPath: skillDir,
    };

    await writeFile(
      resolveInside(skillDir, 'manifest.json'),
      JSON.stringify(installed, null, 2),
      'utf8',
    );
    return installed;
  }

  async uninstall(id: string): Promise<boolean> {
    if (!isSafeSkillId(id)) return false;
    try {
      const skillDir = resolveInside(this.installDir, id);
      await rm(skillDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  async listInstalled(): Promise<InstalledSkill[]> {
    try {
      await mkdir(this.installDir, { recursive: true });
      const entries = await readdir(this.installDir, { withFileTypes: true });
      const skills: InstalledSkill[] = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const manifestPath = join(this.installDir, entry.name, 'manifest.json');
          const content = await readFile(manifestPath, 'utf8');
          skills.push(JSON.parse(content) as InstalledSkill);
        } catch {
          // Skip invalid entries
        }
      }

      return skills;
    } catch {
      return [];
    }
  }

  async isInstalled(id: string): Promise<boolean> {
    if (!isSafeSkillId(id)) return false;
    try {
      const manifestPath = resolveInside(this.installDir, id, 'manifest.json');
      await readFile(manifestPath, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  async getInstalled(id: string): Promise<InstalledSkill | null> {
    if (!isSafeSkillId(id)) return null;
    try {
      const manifestPath = resolveInside(this.installDir, id, 'manifest.json');
      const content = await readFile(manifestPath, 'utf8');
      return JSON.parse(content) as InstalledSkill;
    } catch {
      return null;
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (!isSafeSkillId(id)) return false;
    const skill = await this.getInstalled(id);
    if (!skill) return false;
    skill.enabled = enabled;
    const manifestPath = resolveInside(this.installDir, id, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(skill, null, 2), 'utf8');
    return true;
  }

  /**
   * Compare semver version strings (e.g. "1.2.3").
   * Note: Pre-release suffixes (e.g. "1.0.0-beta") are stripped before comparison.
   * @returns negative if a < b, positive if a > b, 0 if equal
   */
  compareVersions(a: string, b: string): number {
    // Strip pre-release suffixes (e.g. "1.0.0-beta" -> "1.0.0")
    const cleanA = a.split('-')[0] ?? a;
    const cleanB = b.split('-')[0] ?? b;
    const pa = cleanA.split('.').map(Number);
    const pb = cleanB.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      const na = pa[i] ?? 0;
      const nb = pb[i] ?? 0;
      if (na !== nb) return na - nb;
    }
    return 0;
  }
}
