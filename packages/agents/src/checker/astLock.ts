import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { SymbolTag } from '@ghita/shared/node';
import { PolyglotTagParser } from '@ghita/shared/node';
import type { AgentMiddleware, MiddlewareContext } from '../middleware/types.js';
import { loadNative } from '@ghita/native-bridge';

export interface HierarchicalSymbol extends SymbolTag {
  children: HierarchicalSymbol[];
  parentName?: string;
  scope: string;
}

export interface ASTLockConfig {
  lockedSymbols: string[];
  enabled: boolean;
  excludeFiles: string[];
}

// Utility Functions

/**
 * Native hierarchy surface (crates/codegraph `hierarchy.rs` + napi bindings
 * in `napi.rs`): the two O(D²)/O(R×D) containment scans of `buildHierarchy`
 * as flat Int32Array batch calls over the SORTED definitions. Optional in
 * the same sense as `cosineBatch` in packages/ingest/src/retrieval.ts:
 * older/missing addons probe to null and the JS scans below run untouched.
 */
interface CodegraphHierarchyNative {
  definitionParentsFlat(starts: Int32Array, ends: Int32Array): Int32Array;
  referenceParentsFlat(
    starts: Int32Array,
    ends: Int32Array,
    defStarts: Int32Array,
    defEnds: Int32Array,
  ): Int32Array;
}

type HierarchyParentsFn = (
  starts: Int32Array,
  ends: Int32Array,
  defStarts?: Int32Array,
  defEnds?: Int32Array,
) => Int32Array;

interface HierarchyNativeFns {
  definitionParentsFlat: HierarchyParentsFn;
  referenceParentsFlat: HierarchyParentsFn;
}

// `@ghita/agents` declares `@ghita/native-bridge` (monorepo workspace): the
// bridge degrades to { native: false } when the addon is absent, and the
// registered fake in tests reaches the same registry via registerNative().
/**
 * Validate a native parents reply and normalise it to a plain `number[]`.
 * Accepts the contract `Int32Array`; also tolerates any integer ArrayLike
 * reply (a napi Vec<i32> conversion quirk must not silently disable a good
 * addon). Wrong length, non-integer or out-of-range entries
 * (-1 or [0, maxIndexExclusive)) are malformed → null, which latches the
 * native leg off for this module and re-runs the whole JS path.
 */
function toValidParents(raw: unknown, expectedLength: number, maxIndexExclusive: number): number[] | null {
  if (raw == null || typeof raw !== 'object') return null;
  if ((raw as { length?: unknown }).length !== expectedLength) return null;
  const out = new Array<number>(expectedLength);
  for (let i = 0; i < expectedLength; i++) {
    const value = (raw as ArrayLike<unknown>)[i];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < -1 || value >= maxIndexExclusive) {
      return null;
    }
    out[i] = value;
  }
  return out;
}

/**
 * Known-answer probe for one hierarchy leg (retrieval.ts `probeCosineBatch`
 * pattern): defs spans [0,200],[10,90],[20,80],[100,110] → [-1,0,1,0];
 * refs [25,30],[105,108],[500,510] → [2,3,-1] against the same defs.
 * Anything else — absent export, renamed export, throw, wrong shape —
 * resolves to null → pure JS.
 */
function probeHierarchyFn(
  impl: CodegraphHierarchyNative | undefined,
  name: 'definitionParentsFlat' | 'referenceParentsFlat',
): HierarchyParentsFn | null {
  const fn = impl?.[name];
  if (typeof fn !== 'function') return null;
  try {
    const defStarts = new Int32Array([0, 10, 20, 100]);
    const defEnds = new Int32Array([200, 90, 80, 110]);
    let probe: unknown;
    let parents: number[] | null;
    let expected: number[];
    if (name === 'definitionParentsFlat') {
      probe = (fn as (starts: Int32Array, ends: Int32Array) => Int32Array)(defStarts, defEnds);
      parents = toValidParents(probe, 4, 4);
      expected = [-1, 0, 1, 0];
    } else {
      probe = (
        fn as (
          starts: Int32Array,
          ends: Int32Array,
          defStarts: Int32Array,
          defEnds: Int32Array,
        ) => Int32Array
      )(new Int32Array([25, 105, 500]), new Int32Array([30, 108, 510]), defStarts, defEnds);
      parents = toValidParents(probe, 3, 4);
      expected = [2, 3, -1];
    }
    if (!parents) return null;
    for (let i = 0; i < expected.length; i++) {
      if (parents[i] !== expected[i]) return null;
    }
  } catch {
    return null;
  }
  // The two legs have different arities; the cache stores them under their
  // own names and callers always pass the matching argument count.
  return fn as HierarchyParentsFn;
}

// Per-module probe cache (buildHierarchy is a free function, not a class
// instance, so the retrieval.ts per-instance probe lives here instead):
// probed lazily on first use, keyed by the resolved impl identity so a
// re-registered addon (tests) re-probes, and latched off (null) on the
// first malformed real reply — same contract as `this.cosineBatch = null`.
let hierarchyNativeImpl: unknown;
let hierarchyNativeCache: HierarchyNativeFns | null = null;
let hierarchyNativeProbed = false;

function getHierarchyNative(): HierarchyNativeFns | null {
  let impl: CodegraphHierarchyNative | undefined;
  try {
    const bridge = loadNative<CodegraphHierarchyNative>(
      'codegraph',
      undefined as unknown as CodegraphHierarchyNative,
    );
    if (!bridge.native) {
      if (!hierarchyNativeProbed || hierarchyNativeImpl !== undefined) {
        hierarchyNativeImpl = undefined;
        hierarchyNativeCache = null;
        hierarchyNativeProbed = true;
      }
      return null;
    }
    impl = bridge.impl;
  } catch {
    if (!hierarchyNativeProbed || hierarchyNativeImpl !== undefined) {
      hierarchyNativeImpl = undefined;
      hierarchyNativeCache = null;
      hierarchyNativeProbed = true;
    }
    return null;
  }
  if (hierarchyNativeProbed && hierarchyNativeImpl === impl) return hierarchyNativeCache;
  hierarchyNativeImpl = impl;
  hierarchyNativeProbed = true;
  const definitionParentsFlat = probeHierarchyFn(impl, 'definitionParentsFlat');
  const referenceParentsFlat = probeHierarchyFn(impl, 'referenceParentsFlat');
  hierarchyNativeCache =
    definitionParentsFlat && referenceParentsFlat
      ? { definitionParentsFlat, referenceParentsFlat }
      : null;
  return hierarchyNativeCache;
}

/** Latch the native hierarchy leg off for this module (malformed reply). */
function disableHierarchyNative(): void {
  hierarchyNativeCache = null;
}

/**
 * True when `value` survives the Int32Array trip bit-exactly. Non-integer
 * or out-of-i32 lines (NaN, ±Infinity, |line| > 2^31-1, fractions) have no
 * native encoding — the caller keeps the JS path for the whole file.
 */
function fitsInt32Line(value: number): boolean {
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

export function buildHierarchy(tags: SymbolTag[]): HierarchicalSymbol[] {
  const hSymbols: HierarchicalSymbol[] = tags.map((t) => ({
    ...t,
    children: [],
    scope: '',
  }));

  const definitions = hSymbols
    .filter((n) => n.kind === 'definition')
    .sort((a, b) => {
      const sizeA = a.endLine - a.startLine;
      const sizeB = b.endLine - b.startLine;
      return sizeB - sizeA;
    });

  // Native fast path (probe+fallback): when the codegraph hierarchy leg is
  // available AND every line fits i32 exactly, one flat call replaces the
  // O(D²) scan below. The tree/scope assembly stays in TS and runs in the
  // exact old order: children are still pushed by scanning j in ascending
  // (sorted) order, so each parent's children array is built identically;
  // scopes are assigned afterwards (roots first), unchanged. The reference
  // leg is resolved here but only consumed further below, after root
  // scopes exist — same dependency order as the JS loop. Any malformed
  // reply, throw, or out-of-i32 line latches native off and the untouched
  // JS loops run verbatim, so results never change.
  const hierarchyNative = definitions.length > 0 ? getHierarchyNative() : null;
  let nativeDefParents: number[] | null = null;
  let nativeRefParents: number[] | null = null;
  const references = hSymbols.filter((n) => n.kind === 'reference');
  if (hierarchyNative) {
    let fits = true;
    for (const d of definitions) {
      if (!fitsInt32Line(d.startLine) || !fitsInt32Line(d.endLine)) {
        fits = false;
        break;
      }
    }
    if (fits) {
      for (const r of references) {
        if (!fitsInt32Line(r.startLine) || !fitsInt32Line(r.endLine)) {
          fits = false;
          break;
        }
      }
    }
    if (fits) {
      try {
        const defStarts = new Int32Array(definitions.length);
        const defEnds = new Int32Array(definitions.length);
        for (let i = 0; i < definitions.length; i++) {
          const d = definitions[i];
          if (!d) {
            fits = false;
            break;
          }
          defStarts[i] = d.startLine;
          defEnds[i] = d.endLine;
        }
        if (fits) {
          const defParents = toValidParents(
            hierarchyNative.definitionParentsFlat(defStarts, defEnds),
            definitions.length,
            definitions.length,
          );
          if (defParents) {
            let selfParented = false;
            for (let j = 0; j < defParents.length; j++) {
              if (defParents[j] === j) {
                selfParented = true;
                break;
              }
            }
            if (!selfParented) {
              const refStarts = new Int32Array(references.length);
              const refEnds = new Int32Array(references.length);
              for (let i = 0; i < references.length; i++) {
                const r = references[i];
                if (!r) {
                  fits = false;
                  break;
                }
                refStarts[i] = r.startLine;
                refEnds[i] = r.endLine;
              }
              if (fits) {
                const refParents = toValidParents(
                  hierarchyNative.referenceParentsFlat(refStarts, refEnds, defStarts, defEnds),
                  references.length,
                  definitions.length,
                );
                if (refParents) {
                  nativeDefParents = defParents;
                  nativeRefParents = refParents;
                }
              }
            }
          }
        }
      } catch {
        nativeDefParents = null;
        nativeRefParents = null;
      }
      if (!nativeDefParents || !nativeRefParents) disableHierarchyNative();
    }
  }

  if (nativeDefParents) {
    for (let j = 0; j < definitions.length; j++) {
      const child = definitions[j];
      if (!child) continue;
      const parentIndex = nativeDefParents[j] ?? -1;
      if (parentIndex >= 0) {
        const bestParent = definitions[parentIndex];
        if (bestParent) {
          bestParent.children.push(child);
          child.parentName = bestParent.name;
        }
      }
    }
  } else {
    for (let j = 0; j < definitions.length; j++) {
      const child = definitions[j];
      if (!child) continue;
      let bestParent: HierarchicalSymbol | null = null;
      let bestSize = Infinity;
      for (let i = 0; i < definitions.length; i++) {
        if (i === j) continue;
        const candidate = definitions[i];
        if (!candidate) continue;
        const candidateSize = candidate.endLine - candidate.startLine;
        if (
          child.startLine >= candidate.startLine &&
          child.endLine <= candidate.endLine &&
          candidateSize < bestSize
        ) {
          bestParent = candidate;
          bestSize = candidateSize;
        }
      }
      if (bestParent) {
        bestParent.children.push(child);
        child.parentName = bestParent.name;
      }
    }
  }

  const childSet = new Set<HierarchicalSymbol>();
  for (const def of definitions) {
    for (const ch of def.children) {
      childSet.add(ch);
    }
  }
  const rootDefinitions = definitions.filter((d) => !childSet.has(d));

  function assignScope(node: HierarchicalSymbol, parentScope: string): void {
    node.scope = parentScope ? `${parentScope}.${node.name}` : node.name;
    for (const child of node.children) {
      assignScope(child, node.scope);
    }
  }

  for (const node of rootDefinitions) {
    assignScope(node, '');
  }

  if (nativeRefParents) {
    // Index-aligned with `references` (hSymbols order), consumed only now
    // that root scopes exist — the parent scope is already assigned.
    for (let i = 0; i < references.length; i++) {
      const node = references[i];
      if (!node || node.scope) continue;
      const parentIndex = nativeRefParents[i] ?? -1;
      const bestParent = parentIndex >= 0 ? definitions[parentIndex] : undefined;
      node.scope = bestParent ? `${bestParent.scope}.${node.name}` : node.name;
    }
  } else {
    for (const node of hSymbols) {
      if (node.kind === 'reference' && !node.scope) {
        let bestParent: HierarchicalSymbol | null = null;
        let bestSize = Infinity;
        for (const d of definitions) {
          const size = d.endLine - d.startLine;
          if (node.startLine >= d.startLine && node.endLine <= d.endLine && size < bestSize) {
            bestParent = d;
            bestSize = size;
          }
        }
        node.scope = bestParent ? `${bestParent.scope}.${node.name}` : node.name;
      }
    }
  }

  return hSymbols;
}

export function computeSemanticHash(nodeText: string): string {
  const normalized = nodeText.replace(/\s+/g, '');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function loadASTLockConfig(configPath = '.ghita/rules.yaml'): ASTLockConfig {
  const config: ASTLockConfig = {
    lockedSymbols: [],
    enabled: true,
    excludeFiles: [],
  };

  try {
    const resolved = path.resolve(configPath);
    if (!fs.existsSync(resolved)) return config;

    const content = fs.readFileSync(resolved, 'utf-8');
    let currentSection = '';

    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('astLock:')) {
        currentSection = 'astLock';
        continue;
      }

      if (currentSection === 'astLock') {
        if (trimmed.startsWith('enabled:')) {
          config.enabled = trimmed.split(':')[1]?.trim() === 'true';
        } else if (trimmed.startsWith('lockedSymbols:')) {
          currentSection = 'lockedSymbols';
        } else if (trimmed.startsWith('excludeFiles:')) {
          currentSection = 'excludeFiles';
        }
      } else if (currentSection === 'lockedSymbols') {
        if (trimmed.startsWith('- ')) {
          config.lockedSymbols.push(trimmed.slice(2).replace(/["']/g, '').trim());
        } else if (trimmed.includes(':')) {
          if (trimmed.startsWith('excludeFiles:')) {
            currentSection = 'excludeFiles';
          } else {
            currentSection = '';
          }
        }
      } else if (currentSection === 'excludeFiles') {
        if (trimmed.startsWith('- ')) {
          config.excludeFiles.push(trimmed.slice(2).replace(/["']/g, '').trim());
        } else if (trimmed.includes(':')) {
          if (trimmed.startsWith('lockedSymbols:')) {
            currentSection = 'lockedSymbols';
          } else {
            currentSection = '';
          }
        }
      }
    }
  } catch {
    // Trả về mặc định nếu đọc lỗi
  }

  return config;
}

import type BetterSqlite3 from 'better-sqlite3';

type BetterSqlite3Database = InstanceType<typeof BetterSqlite3>;
type BetterSqlite3Statement = BetterSqlite3Database extends { prepare(...args: unknown[]): infer R }
  ? R
  : never;

export class ASTLockLogger {
  private dbPath: string | null = null;
  private db: BetterSqlite3Database | null = null;
  private insertStmt: BetterSqlite3Statement | null = null;
  private isInitialized = false;

  constructor(customDbPath?: string) {
    this.dbPath = customDbPath ?? null;
  }

  private async ensureDb() {
    if (this.isInitialized) return;
    this.isInitialized = true;
    if (!this.dbPath) return;

    try {
      const Database = (await import('better-sqlite3')).default;
      this.db = new Database(this.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ast_lock_violations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          file_path TEXT NOT NULL,
          symbol_name TEXT NOT NULL,
          expected_hash TEXT NOT NULL,
          actual_hash TEXT NOT NULL,
          agent_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_violations_file ON ast_lock_violations(file_path);
      `);
      this.insertStmt = this.db.prepare(`
        INSERT INTO ast_lock_violations (timestamp, file_path, symbol_name, expected_hash, actual_hash, agent_id)
        VALUES (@timestamp, @filePath, @symbolName, @expectedHash, @actualHash, @agentId)
      `);
    } catch (error) {
      console.warn(
        '[ASTLock] SQLite init failed, using in-memory fallback:',
        (error as Error).message,
      );
      this.db = null;
      this.insertStmt = null;
    }
  }

  public async logViolation(
    filePath: string,
    symbolName: string,
    expectedHash: string,
    actualHash: string,
    agentId?: string,
  ) {
    const logPath = '.ghita/ast-lock-violations.log';
    const timestamp = new Date().toISOString();
    const message = `[${timestamp}] VIOLATION in ${filePath} - Symbol '${symbolName}' changed (expected: ${expectedHash}, actual: ${actualHash})\n`;

    try {
      const dir = path.dirname(logPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(logPath, message, 'utf8');
    } catch {
      // Bỏ qua nếu lỗi file
    }

    await this.ensureDb();
    if (this.insertStmt) {
      try {
        this.insertStmt.run({
          timestamp,
          filePath,
          symbolName,
          expectedHash,
          actualHash,
          agentId: agentId ?? 'unknown',
        });
      } catch {
        // Bỏ qua lỗi insert
      }
    }
  }
}

export class ASTLockEngine {
  private parser: PolyglotTagParser;
  private lockedHashes: Map<string, string> = new Map(); // key = "filePath::symbolScope"

  constructor() {
    this.parser = new PolyglotTagParser();
  }

  public async lockSymbols(
    filePath: string,
    code: string,
    lang: string,
    symbolNamesToLock?: string[],
  ) {
    try {
      const tags = await this.parser.extractSymbols(code, lang);
      const hierarchy = buildHierarchy(tags);

      const definitions = hierarchy.filter((t) => t.kind === 'definition');

      for (const def of definitions) {
        const shouldLock =
          !symbolNamesToLock ||
          symbolNamesToLock.length === 0 ||
          symbolNamesToLock.includes(def.scope) ||
          symbolNamesToLock.includes(def.name);
        if (shouldLock && def.nodeText) {
          const hash = computeSemanticHash(def.nodeText);
          const key = `${path.resolve(filePath)}::${def.scope}`;
          this.lockedHashes.set(key, hash);
        }
      }
    } catch (err) {
      console.error(`[ASTLockEngine] Failed to lock symbols for ${filePath}:`, err);
    }
  }

  public async validate(
    filePath: string,
    newCode: string,
    lang: string,
  ): Promise<{ valid: boolean; violations: string[] }> {
    const resolvedPath = path.resolve(filePath);
    const prefix = `${resolvedPath}::`;
    const violations: string[] = [];

    const lockedKeys = [...this.lockedHashes.keys()].filter((k) => k.startsWith(prefix));
    if (lockedKeys.length === 0) {
      return { valid: true, violations: [] };
    }

    try {
      const newTags = await this.parser.extractSymbols(newCode, lang);
      const newHierarchy = buildHierarchy(newTags);
      const newDefinitions = newHierarchy.filter((t) => t.kind === 'definition');

      const newDefMap = new Map<string, HierarchicalSymbol>();
      for (const def of newDefinitions) {
        newDefMap.set(def.scope, def);
      }

      for (const key of lockedKeys) {
        const scope = key.slice(prefix.length);
        const expectedHash = this.lockedHashes.get(key);
        if (!expectedHash) continue;
        const newDef = newDefMap.get(scope);

        if (!newDef) {
          
          violations.push(`AST-LOCK-001: Symbol '${scope}' bị xoá hoặc đổi tên trái phép.`);
          continue;
        }

        if (newDef.nodeText) {
          const actualHash = computeSemanticHash(newDef.nodeText);
          if (expectedHash !== actualHash) {
            violations.push(
              `AST-LOCK-001: Symbol '${scope}' bị sửa đè hoặc thay đổi trái phép ngoài phạm vi cho phép.`,
            );
          }
        }
      }
    } catch (err) {
      
      violations.push(
        `AST-LOCK-001: Không thể phân tích cú pháp AST của mã nguồn mới để thẩm định.`,
      );
    }

    return {
      valid: violations.length === 0,
      violations,
    };
  }

  public getLockedSymbols(): string[] {
    return [...this.lockedHashes.keys()];
  }

  public clear() {
    this.lockedHashes.clear();
  }
}

export class ASTLockMiddleware implements AgentMiddleware {
  readonly name = 'ASTLockMiddleware';
  readonly priority = 10; 

  private engine: ASTLockEngine;
  private logger: ASTLockLogger;
  private configPath = '.ghita/rules.yaml';

  constructor(engine?: ASTLockEngine, customDbPath?: string) {
    this.engine = engine ?? new ASTLockEngine();
    this.logger = new ASTLockLogger(customDbPath);
  }

  private detectLanguageFromPath(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.ts':
        return 'typescript';
      case '.js':
        return 'javascript';
      case '.py':
        return 'python';
      case '.go':
        return 'go';
      case '.rs':
        return 'rust';
      case '.cs':
        return 'c_sharp';
      case '.kt':
      case '.kts':
        return 'kotlin';
      case '.scala':
        return 'scala';
      case '.pas':
      case '.pp':
        return 'pascal';
      default:
        return 'typescript'; // Fallback
    }
  }

  async preTool(
    toolName: string,
    args: Record<string, unknown>,
    context: MiddlewareContext,
  ): Promise<{ proceed: boolean; reason?: string } | void> {
    
    if (
      toolName !== 'writeFile' &&
      toolName !== 'write_to_file' &&
      toolName !== 'replace_file_content' &&
      toolName !== 'multi_replace_file_content'
    ) {
      return;
    }

    const config = loadASTLockConfig(this.configPath);
    if (!config.enabled) return;

    const filePathRaw = (args.filePath ||
      args.filePathRaw ||
      args.targetFile ||
      args.TargetFile) as string;
    if (!filePathRaw) return;

    const resolvedPath = path.resolve(filePathRaw);
    const normalizedPath = resolvedPath.replace(/\\/g, '/');

    const isExcluded = config.excludeFiles.some((pattern) => {
      const normalizedPattern = pattern.replace(/\*/g, '.*');
      return new RegExp(normalizedPattern).test(normalizedPath);
    });
    if (isExcluded) return;

    const lang = this.detectLanguageFromPath(resolvedPath);
    const newContent = (args.content ||
      args.CodeContent ||
      args.ReplacementContent ||
      '') as string;

    if (fs.existsSync(resolvedPath)) {
      try {
        const oldContent = fs.readFileSync(resolvedPath, 'utf8');

        await this.engine.lockSymbols(resolvedPath, oldContent, lang, config.lockedSymbols);
      } catch (err) {
        console.warn(`[ASTLockMiddleware] Failed to lock original file ${resolvedPath}:`, err);
      }
    }

    const result = await this.engine.validate(resolvedPath, newContent, lang);
    if (!result.valid) {
      const reason = result.violations.join('\n');

      for (const violation of result.violations) {
        this.logger.logViolation(
          resolvedPath,
          violation,
          'LOCKED',
          'MODIFIED',
          context.agent?.id || 'agent',
        );
      }

      return {
        proceed: false,
        reason: `[AST-LOCK ERROR] Giao dịch ghi tệp tin bị từ chối.\nLý do:\n${reason}\nVui lòng tự động rollback thay đổi, không chỉnh sửa ngoài phạm vi symbol chỉ định để bảo vệ an toàn API.`,
      };
    }

    return { proceed: true };
  }
}
