// Parity contract tests: TS DocsGriller (this package) vs the Rust
// `run_grill_session` Tauri command (apps/desktop/src-tauri/src/lib.rs).
//
// WHY THIS FILE EXISTS
// The repo contains two independent implementations of the "Socratic docs
// interview / grill" feature:
//   • TS  — src/engineering/docsGriller.ts, exposed as the `/grill-me`
//     slash command (src/commands/builtins.ts) and re-exported from
//     src/node.ts. Runs in Node (sidecar/CLI contexts).
//   • Rust — `run_grill_session` in apps/desktop/src-tauri/src/lib.rs,
//     invoked by the desktop dashboard (DocsGrillerDashboard.tsx).
// They use different algorithms on purpose and run in different runtimes, so
// neither is a drop-in replacement for the other. What MUST NOT drift is the
// OUTPUT SHAPE: the dashboard consumes the Rust serde payload, and any future
// consolidation (dashboard → TS engine via a sidecar endpoint, or
// /grill-me → Rust) has to hand the same shape to the same UI.
//
// The Rust payload contract is transcribed below from the serde structs in
// lib.rs (all `#[serde(rename_all = "camelCase")]`):
//   GrillSession       — lib.rs:1260-1271
//   GrillQuestion      — lib.rs:1252-1258
//   GrillContradiction — lib.rs:1235-1243
//   GrillDocRef        — lib.rs:1245-1250
// The dashboard's expected interface (subset it reads) is declared in
// apps/desktop/src/components/DocsGrillerDashboard.tsx:8-31.
//
// If you change GrillSession/GrillQuestion/Contradiction in
// src/engineering/types.ts, or the Rust structs in lib.rs, update the field
// lists below, both implementations, and DocsGrillerDashboard.tsx together.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DocsGriller,
  createGrillMeCommand,
  GRILL_MODE_LIMITS,
} from '../src/engineering/docsGriller.js';
import type { GrillSession } from '../src/engineering/docsGriller.js';

// Mock fs and child_process (same pattern as docsGriller.test.ts).
// docsGriller.ts calls execFileSync('git', …) per doc; making it throw keeps
// lastModified deterministic (falls back to statSync mtimeMs).
vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
  readdirSync: vi.fn(() => []),
  readFileSync: vi.fn(() => ''),
  writeFileSync: vi.fn(),
  statSync: vi.fn(() => ({ size: 1024, mtimeMs: 1000 })),
  mkdirSync: vi.fn(),
}));

vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => {
    throw new Error('git unavailable in tests');
  }),
}));

// ── Rust serde contract (transcribed from lib.rs, camelCase) ───────────────

const RUST_SESSION_FIELDS = [
  'id',
  'timestamp',
  'docsPath',
  'docsScanned',
  'questions',
  'contradictions',
  'userAnswers',
  'designDecisions',
] as const;

const RUST_QUESTION_FIELDS = ['question', 'sourceDocs', 'severity'] as const;

const RUST_CONTRADICTION_FIELDS = ['topic', 'docA', 'docB', 'severity', 'recommendation'] as const;

const RUST_DOC_REF_FIELDS = ['file', 'excerpt'] as const;

// Severity vocabularies the dashboard renderer accepts
// (DocsGrillerDashboard.tsx:8-31). Rust only ever emits 'warning' questions
// and 'minor'/'major' contradictions; the TS engine may also emit 'info'
// questions and 'critical' contradictions, which the UI handles.
const DASHBOARD_QUESTION_SEVERITIES = ['info', 'warning', 'contradiction'];
const DASHBOARD_CONTRADICTION_SEVERITIES = ['minor', 'major', 'critical'];

// ── Fixtures ────────────────────────────────────────────────────────────────

// Two docs sharing the same first heading ("Auth Design") and near-identical
// bodies — enough for the TS engine's shared-topic/cosine-similarity path to
// produce at least one contradiction and some questions.
const AUTH_DOC_A =
  '# Auth Design\n\nWe use JWT tokens for authentication. The auth service issues tokens and refreshes them on a schedule. Tokens carry user claims.\n';
const AUTH_DOC_B =
  '# Auth Design\n\nWe use JWT tokens for authentication. The auth service issues tokens and refreshes them hourly. Tokens carry user claims and scopes.\n';

interface MockFile {
  content: string;
  size: number;
  mtimeMs: number;
}

/** Point the mocked fs at a virtual docs tree keyed by basename. */
async function setupDocs(files: Record<string, MockFile>): Promise<void> {
  const fs = await import('fs');
  // walkDir() consumes the Dirent API (entry.name / entry.isDirectory()),
  // so return Dirent-like objects — plain strings would throw inside its
  // try/catch and silently yield an empty scan.
  vi.mocked(fs.readdirSync).mockReturnValue(
    Object.keys(files).map((name) => ({ name, isDirectory: () => false })) as never,
  );
  vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) => {
    const name = String(target).split(/[\\/]/).pop() ?? '';
    const entry = files[name];
    if (entry) return entry.content;
    if (name.endsWith('.json')) return '[]'; // grill-history.json read in saveSession
    return '';
  }) as never);
  vi.mocked(fs.statSync).mockImplementation(((target: unknown) => {
    const name = String(target).split(/[\\/]/).pop() ?? '';
    const entry = files[name];
    return { size: entry?.size ?? 1024, mtimeMs: entry?.mtimeMs ?? 1000 } as never;
  }) as never);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('docsGriller parity contract — TS session vs Rust run_grill_session payload', () => {
  let session: GrillSession;

  beforeEach(async () => {
    await setupDocs({
      'a-auth.md': { content: AUTH_DOC_A, size: AUTH_DOC_A.length, mtimeMs: 1000 },
      'b-auth.md': { content: AUTH_DOC_B, size: AUTH_DOC_B.length, mtimeMs: 2000 },
    });
    const griller = new DocsGriller({ docsPath: 'docs/' });
    session = await griller.runGrillSession('docs/', 'deep');
  });

  it('emits every field of the Rust GrillSession contract', () => {
    for (const field of RUST_SESSION_FIELDS) {
      expect(session, `missing Rust contract field: ${field}`).toHaveProperty(field);
    }
    expect(typeof session.id).toBe('string');
    expect(session.id).toMatch(/^grill_/);
    expect(typeof session.timestamp).toBe('string');
    expect(Number.isNaN(Date.parse(session.timestamp))).toBe(false);
    expect(typeof session.docsScanned).toBe('number');
    expect(Number.isInteger(session.docsScanned)).toBe(true);
    expect(Array.isArray(session.questions)).toBe(true);
    expect(Array.isArray(session.contradictions)).toBe(true);
    expect(session.userAnswers).toBeTypeOf('object');
    expect(Array.isArray(session.designDecisions)).toBe(true);
  });

  it('reports the scanned tree the same way the dashboard expects', () => {
    expect(session.docsScanned).toBe(2);
    expect(session.docsPath).toBe('docs/');
    // `mode` is TS-only (Rust has no such field) — see superset test below.
    expect(session.mode).toBe('deep');
  });

  it('questions satisfy the Rust GrillQuestion shape and the dashboard severity vocabulary', () => {
    expect(session.questions.length).toBeGreaterThan(0);
    expect(session.questions.length).toBeLessThanOrEqual(GRILL_MODE_LIMITS.deep);
    for (const q of session.questions) {
      for (const field of RUST_QUESTION_FIELDS) {
        expect(q, `missing Rust contract field: ${field}`).toHaveProperty(field);
      }
      expect(typeof q.question).toBe('string');
      expect(Array.isArray(q.sourceDocs)).toBe(true);
      expect(DASHBOARD_QUESTION_SEVERITIES).toContain(q.severity);
      // TS-only extension (source cross-referencing), invisible to the
      // dashboard: locked so a future consolidation does not lose it.
      expect(Array.isArray(q.sourceCodeFiles)).toBe(true);
    }
  });

  it('contradictions satisfy the Rust GrillContradiction shape', () => {
    expect(session.contradictions.length).toBeGreaterThan(0);
    for (const c of session.contradictions) {
      for (const field of RUST_CONTRADICTION_FIELDS) {
        expect(c, `missing Rust contract field: ${field}`).toHaveProperty(field);
      }
      expect(typeof c.topic).toBe('string');
      expect(typeof c.recommendation).toBe('string');
      expect(DASHBOARD_CONTRADICTION_SEVERITIES).toContain(c.severity);
      for (const ref of [c.docA, c.docB]) {
        for (const field of RUST_DOC_REF_FIELDS) {
          expect(ref, `missing Rust doc-ref field: ${field}`).toHaveProperty(field);
        }
        expect(typeof ref.file).toBe('string');
        expect(typeof ref.excerpt).toBe('string');
      }
    }
    // The dashboard labels docB "Newer (ground truth)"
    // (DocsGrillerDashboard.tsx:327-328). The TS engine places the newest doc
    // (git commit time, else mtime) on the docB side — b-auth.md is newer
    // here, so every contradiction must carry it as docB.
    for (const c of session.contradictions) {
      expect(c.docB.file).toBe('b-auth.md');
    }
  });

  it('serializes to JSON without loss — the shape Tauri invoke would deliver', () => {
    // The dashboard receives exactly this JSON from the Rust command; a TS
    // session handed through the same boundary must survive serialization.
    const round = JSON.parse(JSON.stringify(session)) as GrillSession;
    for (const field of RUST_SESSION_FIELDS) {
      expect(round).toHaveProperty(field);
    }
    expect(round.docsScanned).toBe(session.docsScanned);
    expect(round.questions).toEqual(session.questions);
    expect(round.contradictions).toEqual(session.contradictions);
    expect(round.designDecisions).toEqual(session.designDecisions);
    expect(round.userAnswers).toEqual({});
  });

  it('documents the TS-only superset fields the Rust payload lacks', () => {
    // Rust GrillSession (lib.rs:1260-1271) has no `mode` and no
    // `docCodeContradictions`; GrillQuestion has no `sourceCodeFiles`. The
    // dashboard ignores extra fields, so the TS shape can back the same UI —
    // these tests pin the extras so they are never dropped silently.
    expect(['quick', 'deep', 'adversarial']).toContain(session.mode);
    expect(Array.isArray(session.docCodeContradictions)).toBe(true);
  });

  it('honours the 256 KiB per-file cap that mirrors the Rust bound', async () => {
    // docsGriller.ts skips oversized files; Rust truncates at the same bound.
    // The skip-vs-truncate difference is documented in the engine header —
    // this test locks the TS half of the shared cap.
    await setupDocs({
      'a-auth.md': { content: AUTH_DOC_A, size: AUTH_DOC_A.length, mtimeMs: 1000 },
      'huge.md': { content: 'x'.repeat(10), size: 256 * 1024 + 1, mtimeMs: 1000 },
    });
    const griller = new DocsGriller({ docsPath: 'docs/' });
    const capped = await griller.runGrillSession('docs/', 'quick');
    expect(capped.docsScanned).toBe(1); // huge.md skipped, a-auth.md kept
  });

  it('keeps the /grill-me command contract stable for slash-registry consumers', () => {
    // builtins.ts spreads createGrillMeCommand() into the slash registry;
    // the registry (commands/registry.ts resolve()) matches on `trigger`.
    // Lock the fields the registry and builtins.ts depend on.
    const cmd = createGrillMeCommand();
    expect(cmd.trigger).toBe('/grill-me');
    expect(cmd.name).toBe('Grill Me');
    expect(typeof cmd.usage).toBe('string');
    expect(typeof cmd.description).toBe('string');
    expect(typeof cmd.execute).toBe('function');
  });
});