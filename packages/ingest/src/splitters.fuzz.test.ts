// v1.2.0-demo1 review pass — golden fixtures for splitters.
// FROZEN golden literals captured from the JS fallback (bridge forced off via
// loadSplitters(false)) on 2026-12-13. The live JS-vs-native oracle comparison
// for the deterministic matrix below is REMOVED: expected outputs are pinned
// literals so a later narrowing of splitFixed/splitMarkdown in splitters.ts
// is caught by a diff instead of silently tracking a moving oracle.
// Regenerate ONLY by re-running the JS fallback on these exact inputs and
// pasting new literals after review. Coverage: Vietnamese/CJK BMP shapes x 5
// option sets, empty/whitespace text, markdown headings (incl. ####
// non-heading, empty heading), oversized sections. Huge chunkSize=1 cases
// (oi=3) and oversized si=6 at oi>0 are pinned by exact chunk counts (no
// 500-3003-chunk literals); emoji surrogate safety likewise uses exact counts
// + no-lone-surrogate checks. The seeded randomized round at the bottom KEEPS
// its live native-vs-JS comparison (non-golden property check).
import { describe, it, expect, vi } from 'vitest';
import type { ChunkingOptions } from './types.js';
import type * as SplittersNS from './splitters.js';
import type * as NativeBridgeNS from '@ghita/native-bridge';

type SplittersModule = typeof SplittersNS;

async function loadSplitters(nativeEnabled: boolean): Promise<SplittersModule> {
  vi.resetModules();
  vi.doMock('@ghita/native-bridge', async (importOriginal) => {
    const orig = await importOriginal<NativeBridgeNS>();
    if (nativeEnabled) return orig;
    return {
      ...orig,
      loadNative: () => ({
        native: false,
        impl: undefined,
        fallbackReason: 'parity-test: native disabled',
      }),
    };
  });
  return import('./splitters.js');
}

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** A string is surrogate-safe if it contains no lone surrogates. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const BMP_SHAPES = [
  'Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. '.repeat(30),
  '中文测试：中文文本的中文分词与拆分处理。'.repeat(25),
  `${'line\n'.repeat(50)  }## Heading\nbody text\n\n### Sub\nmore`,
  'a'.repeat(1),
  '   \n\n  ',
  '',
  `## H\n\n${  'x'.repeat(3000)}`,
  '#### not\n## yes\nbody',
  '##   \ncontent after empty heading',
];

const OPTIONS: ChunkingOptions[] = [
  {},
  { chunkSize: 40, overlap: 4 },
  { chunkSize: 37, overlap: 100 }, // overlap > chunkSize/2 → clamp path
  { chunkSize: 1, overlap: 0 },
  { chunkSize: 1200, overlap: 0 },
];

// Golden JS-fallback outputs (bridge off), captured verbatim 2026-12-13.
// oi = index into OPTIONS, si = index into BMP_SHAPES. The huge oi=3
// (chunkSize=1) cases and the (oi>0, si=6) 3000-char oversized cases are
// pinned by chunk-count guards below, not literals (see header).
const GOLDEN: Array<{ oi: number; si: number; fixed: string[]; markdown: string[] }> = [
  {
    oi: 0,
    si: 0,
    fixed: [
      "Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
    ],
    markdown: [
      "Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ.",
    ],
  },
  {
    oi: 0,
    si: 1,
    fixed: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
    markdown: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
  },
  {
    oi: 0,
    si: 2,
    fixed: [
      "line\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\n## Heading\nbody text\n\n### Sub\nmore",
    ],
    markdown: [
      "line\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline",
      "## Heading\n\nbody text",
      "## Sub\n\nmore",
    ],
  },
  {
    oi: 0,
    si: 3,
    fixed: [
      "a",
    ],
    markdown: [
      "a",
    ],
  },
  {
    oi: 0,
    si: 4,
    fixed: [],
    markdown: [],
  },
  {
    oi: 0,
    si: 5,
    fixed: [],
    markdown: [],
  },
  {
    oi: 0,
    si: 6,
    fixed: [
      "## H\n\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    ],
    markdown: [
      "## H\n\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    ],
  },
  {
    oi: 0,
    si: 7,
    fixed: [
      "#### not\n## yes\nbody",
    ],
    markdown: [
      "#### not",
      "## yes\n\nbody",
    ],
  },
  {
    oi: 0,
    si: 8,
    fixed: [
      "##   \ncontent after empty heading",
    ],
    markdown: [
      "content after empty heading",
    ],
  },
  {
    oi: 1,
    si: 0,
    fixed: [
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. ",
    ],
    markdown: [
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " thế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      " ơ ư đ. Xin chào thế giới tiếng Việt có ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      " đ. Xin chào thế giới tiếng Việt có dấu:",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "Xin chào thế giới tiếng Việt có dấu: ă â",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      "chào thế giới tiếng Việt có dấu: ă â ê ô",
      " ê ô ơ ư đ.",
    ],
  },
  {
    oi: 1,
    si: 1,
    fixed: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
    markdown: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
  },
  {
    oi: 1,
    si: 2,
    fixed: [
      "line\nline\nline\nline\nline\nline\nline\nline\n",
      "ine\nline\nline\nline\nline\nline\nline\nline\nl",
      "ne\nline\nline\nline\nline\nline\nline\nline\nli",
      "e\nline\nline\nline\nline\nline\nline\nline\nlin",
      "\nline\nline\nline\nline\nline\nline\nline\nline",
      "line\nline\nline\nline\nline\nline\nline\nline\n",
      "ine\nline\nline\nline\nline\nline\nline\n## Hea",
      " Heading\nbody text\n\n### Sub\nmore",
    ],
    markdown: [
      "line\nline\nline\nline\nline\nline\nline\nline\n",
      "ine\nline\nline\nline\nline\nline\nline\nline\nl",
      "ne\nline\nline\nline\nline\nline\nline\nline\nli",
      "e\nline\nline\nline\nline\nline\nline\nline\nlin",
      "\nline\nline\nline\nline\nline\nline\nline\nline",
      "line\nline\nline\nline\nline\nline\nline\nline\n",
      "ine\nline\nline\nline\nline\nline\nline",
      "## Heading\n\nbody text",
      "## Sub\n\nmore",
    ],
  },
  {
    oi: 1,
    si: 3,
    fixed: [
      "a",
    ],
    markdown: [
      "a",
    ],
  },
  {
    oi: 1,
    si: 4,
    fixed: [],
    markdown: [],
  },
  {
    oi: 1,
    si: 5,
    fixed: [],
    markdown: [],
  },
  {
    oi: 1,
    si: 7,
    fixed: [
      "#### not\n## yes\nbody",
    ],
    markdown: [
      "#### not",
      "## yes\n\nbody",
    ],
  },
  {
    oi: 1,
    si: 8,
    fixed: [
      "##   \ncontent after empty heading",
    ],
    markdown: [
      "content after empty heading",
    ],
  },
  {
    oi: 2,
    si: 0,
    fixed: [
      "Xin chào thế giới tiếng Việt có dấu: ",
      "iếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " â ê ô ơ ư đ. Xin chào thế giới tiếng",
      "hào thế giới tiếng Việt có dấu: ă â ê",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào ",
      "ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "hế giới tiếng Việt có dấu: ă â ê ô ơ ",
      "có dấu: ă â ê ô ơ ư đ. Xin chào thế g",
      " đ. Xin chào thế giới tiếng Việt có d",
      "ới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      "u: ă â ê ô ơ ư đ. Xin chào thế giới t",
      "in chào thế giới tiếng Việt có dấu: ă",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin c",
      "â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ào thế giới tiếng Việt có dấu: ă â ê ",
      "iệt có dấu: ă â ê ô ơ ư đ. Xin chào t",
      " ơ ư đ. Xin chào thế giới tiếng Việt ",
      "ế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      "ó dấu: ă â ê ô ơ ư đ. Xin chào thế gi",
      "đ. Xin chào thế giới tiếng Việt có dấ",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. X",
      ": ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "n chào thế giới tiếng Việt có dấu: ă ",
      "ng Việt có dấu: ă â ê ô ơ ư đ. Xin ch",
      " ê ô ơ ư đ. Xin chào thế giới tiếng V",
      "o thế giới tiếng Việt có dấu: ă â ê ô",
      "ệt có dấu: ă â ê ô ơ ư đ. Xin chào th",
      "ơ ư đ. Xin chào thế giới tiếng Việt c",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư ",
      " dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      ". Xin chào thế giới tiếng Việt có dấu",
      " tiếng Việt có dấu: ă â ê ô ơ ư đ. Xi",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiế",
      " chào thế giới tiếng Việt có dấu: ă â",
      "g Việt có dấu: ă â ê ô ơ ư đ. Xin chà",
      "ê ô ơ ư đ. Xin chào thế giới tiếng Vi",
      " thế giới tiếng Việt có dấu: ă â ê ô ",
      "t có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " ư đ. Xin chào thế giới tiếng Việt có",
      "giới tiếng Việt có dấu: ă â ê ô ơ ư đ",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới",
      " Xin chào thế giới tiếng Việt có dấu:",
      "tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin",
      "ă â ê ô ơ ư đ. Xin chào thế giới tiến",
      "chào thế giới tiếng Việt có dấu: ă â ",
      " Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      " ô ơ ư đ. Xin chào thế giới tiếng Việ",
      "thế giới tiếng Việt có dấu: ă â ê ô ơ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế ",
      "ư đ. Xin chào thế giới tiếng Việt có ",
      "iới tiếng Việt có dấu: ă â ê ô ơ ư đ.",
      "ấu: ă â ê ô ơ ư đ. Xin chào thế giới ",
      "Xin chào thế giới tiếng Việt có dấu: ",
      "iếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " â ê ô ơ ư đ. Xin chào thế giới tiếng",
      "hào thế giới tiếng Việt có dấu: ă â ê",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào ",
      "ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "hế giới tiếng Việt có dấu: ă â ê ô ơ ",
      "có dấu: ă â ê ô ơ ư đ. Xin chào thế g",
      " đ. Xin chào thế giới tiếng Việt có d",
      "ới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      "u: ă â ê ô ơ ư đ. Xin chào thế giới t",
      "in chào thế giới tiếng Việt có dấu: ă",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin c",
      "â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ào thế giới tiếng Việt có dấu: ă â ê ",
      "iệt có dấu: ă â ê ô ơ ư đ. Xin chào t",
      " ơ ư đ. Xin chào thế giới tiếng Việt ",
      "ế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      "ó dấu: ă â ê ô ơ ư đ. Xin chào thế gi",
      "đ. Xin chào thế giới tiếng Việt có dấ",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. X",
      ": ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "n chào thế giới tiếng Việt có dấu: ă ",
      "ng Việt có dấu: ă â ê ô ơ ư đ. Xin ch",
      " ê ô ơ ư đ. Xin chào thế giới tiếng V",
      "o thế giới tiếng Việt có dấu: ă â ê ô",
      "ệt có dấu: ă â ê ô ơ ư đ. Xin chào th",
      "ơ ư đ. Xin chào thế giới tiếng Việt c",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư ",
      " dấu: ă â ê ô ơ ư đ. ",
    ],
    markdown: [
      "Xin chào thế giới tiếng Việt có dấu: ",
      "iếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " â ê ô ơ ư đ. Xin chào thế giới tiếng",
      "hào thế giới tiếng Việt có dấu: ă â ê",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào ",
      "ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "hế giới tiếng Việt có dấu: ă â ê ô ơ ",
      "có dấu: ă â ê ô ơ ư đ. Xin chào thế g",
      " đ. Xin chào thế giới tiếng Việt có d",
      "ới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      "u: ă â ê ô ơ ư đ. Xin chào thế giới t",
      "in chào thế giới tiếng Việt có dấu: ă",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin c",
      "â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ào thế giới tiếng Việt có dấu: ă â ê ",
      "iệt có dấu: ă â ê ô ơ ư đ. Xin chào t",
      " ơ ư đ. Xin chào thế giới tiếng Việt ",
      "ế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      "ó dấu: ă â ê ô ơ ư đ. Xin chào thế gi",
      "đ. Xin chào thế giới tiếng Việt có dấ",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. X",
      ": ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "n chào thế giới tiếng Việt có dấu: ă ",
      "ng Việt có dấu: ă â ê ô ơ ư đ. Xin ch",
      " ê ô ơ ư đ. Xin chào thế giới tiếng V",
      "o thế giới tiếng Việt có dấu: ă â ê ô",
      "ệt có dấu: ă â ê ô ơ ư đ. Xin chào th",
      "ơ ư đ. Xin chào thế giới tiếng Việt c",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư ",
      " dấu: ă â ê ô ơ ư đ. Xin chào thế giớ",
      ". Xin chào thế giới tiếng Việt có dấu",
      " tiếng Việt có dấu: ă â ê ô ơ ư đ. Xi",
      " ă â ê ô ơ ư đ. Xin chào thế giới tiế",
      " chào thế giới tiếng Việt có dấu: ă â",
      "g Việt có dấu: ă â ê ô ơ ư đ. Xin chà",
      "ê ô ơ ư đ. Xin chào thế giới tiếng Vi",
      " thế giới tiếng Việt có dấu: ă â ê ô ",
      "t có dấu: ă â ê ô ơ ư đ. Xin chào thế",
      " ư đ. Xin chào thế giới tiếng Việt có",
      "giới tiếng Việt có dấu: ă â ê ô ơ ư đ",
      "dấu: ă â ê ô ơ ư đ. Xin chào thế giới",
      " Xin chào thế giới tiếng Việt có dấu:",
      "tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin",
      "ă â ê ô ơ ư đ. Xin chào thế giới tiến",
      "chào thế giới tiếng Việt có dấu: ă â ",
      " Việt có dấu: ă â ê ô ơ ư đ. Xin chào",
      " ô ơ ư đ. Xin chào thế giới tiếng Việ",
      "thế giới tiếng Việt có dấu: ă â ê ô ơ",
      " có dấu: ă â ê ô ơ ư đ. Xin chào thế ",
      "ư đ. Xin chào thế giới tiếng Việt có ",
      "iới tiếng Việt có dấu: ă â ê ô ơ ư đ.",
      "ấu: ă â ê ô ơ ư đ. Xin chào thế giới ",
      "Xin chào thế giới tiếng Việt có dấu: ",
      "iếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      " â ê ô ơ ư đ. Xin chào thế giới tiếng",
      "hào thế giới tiếng Việt có dấu: ă â ê",
      "Việt có dấu: ă â ê ô ơ ư đ. Xin chào ",
      "ô ơ ư đ. Xin chào thế giới tiếng Việt",
      "hế giới tiếng Việt có dấu: ă â ê ô ơ ",
      "có dấu: ă â ê ô ơ ư đ. Xin chào thế g",
      " đ. Xin chào thế giới tiếng Việt có d",
      "ới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
      "u: ă â ê ô ơ ư đ. Xin chào thế giới t",
      "in chào thế giới tiếng Việt có dấu: ă",
      "ếng Việt có dấu: ă â ê ô ơ ư đ. Xin c",
      "â ê ô ơ ư đ. Xin chào thế giới tiếng ",
      "ào thế giới tiếng Việt có dấu: ă â ê ",
      "iệt có dấu: ă â ê ô ơ ư đ. Xin chào t",
      " ơ ư đ. Xin chào thế giới tiếng Việt ",
      "ế giới tiếng Việt có dấu: ă â ê ô ơ ư",
      "ó dấu: ă â ê ô ơ ư đ. Xin chào thế gi",
      "đ. Xin chào thế giới tiếng Việt có dấ",
      "i tiếng Việt có dấu: ă â ê ô ơ ư đ. X",
      ": ă â ê ô ơ ư đ. Xin chào thế giới ti",
      "n chào thế giới tiếng Việt có dấu: ă ",
      "ng Việt có dấu: ă â ê ô ơ ư đ. Xin ch",
      " ê ô ơ ư đ. Xin chào thế giới tiếng V",
      "o thế giới tiếng Việt có dấu: ă â ê ô",
      "ệt có dấu: ă â ê ô ơ ư đ. Xin chào th",
      "ơ ư đ. Xin chào thế giới tiếng Việt c",
      " giới tiếng Việt có dấu: ă â ê ô ơ ư ",
      " dấu: ă â ê ô ơ ư đ.",
    ],
  },
  {
    oi: 2,
    si: 1,
    fixed: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分",
      "。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与",
      "处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分",
      "拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中",
      "词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本",
      "文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文",
      "的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：",
      "文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测",
      "中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中",
      "试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理",
      "文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分",
      "。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与",
      "处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分",
      "拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
    markdown: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分",
      "。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与",
      "处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分",
      "拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文",
      "与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中",
      "词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的",
      "分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本",
      "文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文",
      "中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文",
      "的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中",
      "本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：",
      "文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试",
      "文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测",
      "中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文",
      "：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中",
      "试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
      "测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理",
      "文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处",
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分",
      "。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆",
      "理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与",
      "处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词",
      "分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分",
      "拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
  },
  {
    oi: 2,
    si: 2,
    fixed: [
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline\nline\nline\nline\n",
      "ne\nline\nline\nline\nline\nline\nline\nline",
      "ine\nline\nline\nline\nline\nline\nline\nlin",
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline\nline\nline\nline\n",
      "ne\nline\nline\nline\nline\nline\nline\nline",
      "ine\nline\nline\nline\nline\nline\nline\nlin",
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline\n## Heading\nbody",
      "ne\n## Heading\nbody text\n\n### Sub\nmore",
    ],
    markdown: [
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline\nline\nline\nline\n",
      "ne\nline\nline\nline\nline\nline\nline\nline",
      "ine\nline\nline\nline\nline\nline\nline\nlin",
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline\nline\nline\nline\n",
      "ne\nline\nline\nline\nline\nline\nline\nline",
      "ine\nline\nline\nline\nline\nline\nline\nlin",
      "line\nline\nline\nline\nline\nline\nline\nli",
      "\nline\nline\nline\nline\nline\nline\nline\nl",
      "e\nline\nline\nline\nline",
      "## Heading\n\nbody text",
      "## Sub\n\nmore",
    ],
  },
  {
    oi: 2,
    si: 3,
    fixed: [
      "a",
    ],
    markdown: [
      "a",
    ],
  },
  {
    oi: 2,
    si: 4,
    fixed: [],
    markdown: [],
  },
  {
    oi: 2,
    si: 5,
    fixed: [],
    markdown: [],
  },
  {
    oi: 2,
    si: 7,
    fixed: [
      "#### not\n## yes\nbody",
    ],
    markdown: [
      "#### not",
      "## yes\n\nbody",
    ],
  },
  {
    oi: 2,
    si: 8,
    fixed: [
      "##   \ncontent after empty heading",
    ],
    markdown: [
      "content after empty heading",
    ],
  },
  {
    oi: 4,
    si: 0,
    fixed: [
      "Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. ",
    ],
    markdown: [
      "Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin ",
      "chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ. Xin chào thế giới tiếng Việt có dấu: ă â ê ô ơ ư đ.",
    ],
  },
  {
    oi: 4,
    si: 1,
    fixed: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
    markdown: [
      "中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。中文测试：中文文本的中文分词与拆分处理。",
    ],
  },
  {
    oi: 4,
    si: 2,
    fixed: [
      "line\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\n## Heading\nbody text\n\n### Sub\nmore",
    ],
    markdown: [
      "line\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline",
      "## Heading\n\nbody text",
      "## Sub\n\nmore",
    ],
  },
  {
    oi: 4,
    si: 3,
    fixed: [
      "a",
    ],
    markdown: [
      "a",
    ],
  },
  {
    oi: 4,
    si: 4,
    fixed: [],
    markdown: [],
  },
  {
    oi: 4,
    si: 5,
    fixed: [],
    markdown: [],
  },
  {
    oi: 4,
    si: 7,
    fixed: [
      "#### not\n## yes\nbody",
    ],
    markdown: [
      "#### not",
      "## yes\n\nbody",
    ],
  },
  {
    oi: 4,
    si: 8,
    fixed: [
      "##   \ncontent after empty heading",
    ],
    markdown: [
      "content after empty heading",
    ],
  },
];

describe('splitters golden fixtures (BMP)', () => {
  for (const g of GOLDEN) {
    it('splitFixed golden opts#' + g.oi + ' shape#' + g.si, async () => {
      const js = await loadSplitters(false);
      const text = BMP_SHAPES[g.si];
      const opts = OPTIONS[g.oi];
      if (text === undefined || opts === undefined) throw new Error('bad golden index oi=' + g.oi + ' si=' + g.si);
      expect(js.splitFixed(text, opts)).toEqual(g.fixed);
    });
    it('splitMarkdown golden opts#' + g.oi + ' shape#' + g.si, async () => {
      const js = await loadSplitters(false);
      const text = BMP_SHAPES[g.si];
      const opts = OPTIONS[g.oi];
      if (text === undefined || opts === undefined) throw new Error('bad golden index oi=' + g.oi + ' si=' + g.si);
      expect(js.splitMarkdown(text, opts)).toEqual(g.markdown);
    });
  }
});

// oi=3 is { chunkSize: 1, overlap: 0 }: every code point becomes its own
// chunk (whitespace-only chunks are filtered by the fallback). Exact counts
// captured from the JS fallback; si=6 oversized (oi>0) counts likewise.
const OI3_COUNTS: Record<number, { fixed: number; markdown: number }> = {
  0: { fixed: 1110, markdown: 1110 },
  1: { fixed: 500, markdown: 500 },
  2: { fixed: 227, markdown: 226 },
  3: { fixed: 1, markdown: 1 },
  4: { fixed: 0, markdown: 0 },
  5: { fixed: 0, markdown: 0 },
  6: { fixed: 3003, markdown: 3003 },
  7: { fixed: 16, markdown: 16 },
  8: { fixed: 26, markdown: 24 },
};
const OVERSIZED_COUNTS: Record<number, { fixed: number; markdown: number }> = {
  1: { fixed: 84, markdown: 84 },
  2: { fixed: 158, markdown: 158 },
};

describe('splitters — chunkSize=1 / oversized count guards', () => {
  for (const [si, siText] of BMP_SHAPES.entries()) {
    const counts = OI3_COUNTS[si];
    it('splitFixed oi=3 shape#' + si + ' chunk count', async () => {
      const js = await loadSplitters(false);
      if (!counts) throw new Error('missing OI3 count for shape#' + si);
      const opts = OPTIONS[3];
      if (!opts) throw new Error('missing OPTIONS[3]');
      expect(js.splitFixed(siText, opts).length).toBe(counts.fixed);
    });
    it('splitMarkdown oi=3 shape#' + si + ' chunk count', async () => {
      const js = await loadSplitters(false);
      if (!counts) throw new Error('missing OI3 count for shape#' + si);
      const opts = OPTIONS[3];
      if (!opts) throw new Error('missing OPTIONS[3]');
      expect(js.splitMarkdown(siText, opts).length).toBe(counts.markdown);
    });
  }
  for (const oi of [1, 2]) {
    const counts = OVERSIZED_COUNTS[oi];
    const text = BMP_SHAPES[6];
    const opts = OPTIONS[oi];
    it('splitFixed oversized oi=' + oi + ' si=6 chunk count', async () => {
      const js = await loadSplitters(false);
      if (!counts || text === undefined || !opts) throw new Error('missing oversized guard oi=' + oi);
      expect(js.splitFixed(text, opts).length).toBe(counts.fixed);
    });
    it('splitMarkdown oversized oi=' + oi + ' si=6 chunk count', async () => {
      const js = await loadSplitters(false);
      if (!counts || text === undefined || !opts) throw new Error('missing oversized guard oi=' + oi);
      expect(js.splitMarkdown(text, opts).length).toBe(counts.markdown);
    });
  }
});

describe('splitters — surrogate safety (emoji must never be split)', () => {
  const emojiText = '🚀🔥💡'.repeat(100); // 600 UTF-16 units of pure pairs
  // Exact chunk counts captured from the JS fallback (overlap=3):
  const EMOJI_COUNTS: Record<number, number> = { 5: 299, 7: 150, 9: 100, 1201: 1 };
  it('splitFixed JS never emits lone surrogates', async () => {
    const js = await loadSplitters(false);
    for (const cs of [5, 7, 9, 1201]) {
      const parts = js.splitFixed(emojiText, { chunkSize: cs, overlap: 3 });
      expect(parts.length, 'chunkSize=' + cs).toBe(EMOJI_COUNTS[cs]);
      for (const p of parts) {
        expect(hasLoneSurrogate(p), `chunkSize=${cs} chunk starts ${p.slice(0, 6)}`).toBe(false);
      }
    }
  });
  it('splitFixed native never emits lone surrogates', async () => {
    const native = await loadSplitters(true);
    const parts = native.splitFixed(emojiText, { chunkSize: 5, overlap: 3 });
    for (const p of parts) expect(hasLoneSurrogate(p)).toBe(false);
  });
});

describe('splitters — randomized BMP fuzz (50 rounds)', () => {
  const rnd = seeded(424242);
  const alphabet = ['ab', '中文', 'éá', '## H', '### S', '#### N', '', ' ', '\n', 'x'];
  it('splitFixed + splitMarkdown parity', async () => {
    const js = await loadSplitters(false);
    const native = await loadSplitters(true);
    for (let f = 0; f < 50; f++) {
      const mk = (len: number) =>
        Array.from({ length: len }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join(' ');
      const a = mk(1 + Math.floor(rnd() * 80));
      const opts: ChunkingOptions = {
        chunkSize: 1 + Math.floor(rnd() * 60),
        overlap: Math.floor(rnd() * 40),
      };
      expect(native.splitFixed(a, opts), `round ${f} fixed`).toEqual(js.splitFixed(a, opts));
      expect(native.splitMarkdown(a, opts), `round ${f} md`).toEqual(js.splitMarkdown(a, opts));
    }
  });
});
