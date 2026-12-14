// Golden-fixture regression for ingest splitters (BUG-001/BUG-004, v1.2.0-demo1).
// FROZEN golden literals captured from the JS fallback (bridge forced off via
// loadSplitters(false)) on 2026-12-13. The native path is NO LONGER compared
// against a live JS oracle here: these literals pin the current JS-fallback
// output so a later narrowing of splitFixed/splitMarkdown in splitters.ts
// (next execution round) is caught by a diff instead of silently tracking a
// moving oracle. Regenerate ONLY by re-running the JS fallback on these exact
// fixtures and pasting the new literals — never by hand-editing expectations
// to match a changed implementation without review.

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
      loadNative: () => ({ native: false, impl: undefined, fallbackReason: 'parity-test: native disabled' }),
    };
  });
  return import('./splitters.js');
}

const FIXTURES: Array<{ name: string; text: string; options?: ChunkingOptions }> = [
  { name: 'ascii markdown', text: '# Title\n\npara one\n\n## Sub\n\npara two' },
  { name: 'h4 not heading', text: '#### nope\nbody text here' },
  { name: 'heading only', text: '## Solo\n\n## Next\nbody' },
  { name: 'cjk fixed', text: '中文测试：中文文本的中文分词与拆分处理。'.repeat(20), options: { chunkSize: 40, overlap: 4 } },
  { name: 'vietnamese fixed', text: 'Xin chào thế giới tiếng Việt có dấu. '.repeat(30), options: { chunkSize: 37, overlap: 9 } },
  { name: 'emoji markdown', text: '# 🚀 中文标题\n\nbody\n\n## English Sub\n\n🚀🔥💡 tail' },
  { name: 'oversized section', text: `## Big\n${'y'.repeat(2500)}`, options: { chunkSize: 500, overlap: 100 } },
  { name: 'single char', text: 'x' },
  { name: 'empty', text: '' },
  { name: 'whitespace only', text: '   \n\n  ' },
];

// Golden outputs of the JS fallback (bridge off) for both splitters, captured
// verbatim. Keyed by fixture name. null = "no golden pinned" (must not happen:
// every FIXTURES entry must have one — the lookup below throws otherwise).
const GOLDEN: Record<string, { fixed: string[]; markdown: string[] }> = {
  "ascii markdown": {
    fixed: [
      "# Title\n\npara one\n\n## Sub\n\npara two",
    ],
    markdown: [
      "## Title\n\npara one",
      "## Sub\n\npara two",
    ],
  },
  "h4 not heading": {
    fixed: [
      "#### nope\nbody text here",
    ],
    markdown: [
      "#### nope\nbody text here",
    ],
  },
  "heading only": {
    fixed: [
      "## Solo\n\n## Next\nbody",
    ],
    markdown: [
      "## Solo",
      "## Next\n\nbody",
    ],
  },
  "cjk fixed": {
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
    ],
  },
  "vietnamese fixed": {
    fixed: [
      "Xin chào thế giới tiếng Việt có dấu. ",
      " có dấu. Xin chào thế giới tiếng Việt",
      "iếng Việt có dấu. Xin chào thế giới t",
      "hế giới tiếng Việt có dấu. Xin chào t",
      "in chào thế giới tiếng Việt có dấu. X",
      "có dấu. Xin chào thế giới tiếng Việt ",
      "ếng Việt có dấu. Xin chào thế giới ti",
      "ế giới tiếng Việt có dấu. Xin chào th",
      "n chào thế giới tiếng Việt có dấu. Xi",
      "ó dấu. Xin chào thế giới tiếng Việt c",
      "ng Việt có dấu. Xin chào thế giới tiế",
      " giới tiếng Việt có dấu. Xin chào thế",
      " chào thế giới tiếng Việt có dấu. Xin",
      " dấu. Xin chào thế giới tiếng Việt có",
      "g Việt có dấu. Xin chào thế giới tiến",
      "giới tiếng Việt có dấu. Xin chào thế ",
      "chào thế giới tiếng Việt có dấu. Xin ",
      "dấu. Xin chào thế giới tiếng Việt có ",
      " Việt có dấu. Xin chào thế giới tiếng",
      "iới tiếng Việt có dấu. Xin chào thế g",
      "hào thế giới tiếng Việt có dấu. Xin c",
      "ấu. Xin chào thế giới tiếng Việt có d",
      "Việt có dấu. Xin chào thế giới tiếng ",
      "ới tiếng Việt có dấu. Xin chào thế gi",
      "ào thế giới tiếng Việt có dấu. Xin ch",
      "u. Xin chào thế giới tiếng Việt có dấ",
      "iệt có dấu. Xin chào thế giới tiếng V",
      "i tiếng Việt có dấu. Xin chào thế giớ",
      "o thế giới tiếng Việt có dấu. Xin chà",
      ". Xin chào thế giới tiếng Việt có dấu",
      "ệt có dấu. Xin chào thế giới tiếng Vi",
      " tiếng Việt có dấu. Xin chào thế giới",
      " thế giới tiếng Việt có dấu. Xin chào",
      " Xin chào thế giới tiếng Việt có dấu.",
      "t có dấu. Xin chào thế giới tiếng Việ",
      "tiếng Việt có dấu. Xin chào thế giới ",
      "thế giới tiếng Việt có dấu. Xin chào ",
      "Xin chào thế giới tiếng Việt có dấu. ",
      " có dấu. Xin chào thế giới tiếng Việt",
      "iếng Việt có dấu. ",
    ],
    markdown: [
      "Xin chào thế giới tiếng Việt có dấu. ",
      " có dấu. Xin chào thế giới tiếng Việt",
      "iếng Việt có dấu. Xin chào thế giới t",
      "hế giới tiếng Việt có dấu. Xin chào t",
      "in chào thế giới tiếng Việt có dấu. X",
      "có dấu. Xin chào thế giới tiếng Việt ",
      "ếng Việt có dấu. Xin chào thế giới ti",
      "ế giới tiếng Việt có dấu. Xin chào th",
      "n chào thế giới tiếng Việt có dấu. Xi",
      "ó dấu. Xin chào thế giới tiếng Việt c",
      "ng Việt có dấu. Xin chào thế giới tiế",
      " giới tiếng Việt có dấu. Xin chào thế",
      " chào thế giới tiếng Việt có dấu. Xin",
      " dấu. Xin chào thế giới tiếng Việt có",
      "g Việt có dấu. Xin chào thế giới tiến",
      "giới tiếng Việt có dấu. Xin chào thế ",
      "chào thế giới tiếng Việt có dấu. Xin ",
      "dấu. Xin chào thế giới tiếng Việt có ",
      " Việt có dấu. Xin chào thế giới tiếng",
      "iới tiếng Việt có dấu. Xin chào thế g",
      "hào thế giới tiếng Việt có dấu. Xin c",
      "ấu. Xin chào thế giới tiếng Việt có d",
      "Việt có dấu. Xin chào thế giới tiếng ",
      "ới tiếng Việt có dấu. Xin chào thế gi",
      "ào thế giới tiếng Việt có dấu. Xin ch",
      "u. Xin chào thế giới tiếng Việt có dấ",
      "iệt có dấu. Xin chào thế giới tiếng V",
      "i tiếng Việt có dấu. Xin chào thế giớ",
      "o thế giới tiếng Việt có dấu. Xin chà",
      ". Xin chào thế giới tiếng Việt có dấu",
      "ệt có dấu. Xin chào thế giới tiếng Vi",
      " tiếng Việt có dấu. Xin chào thế giới",
      " thế giới tiếng Việt có dấu. Xin chào",
      " Xin chào thế giới tiếng Việt có dấu.",
      "t có dấu. Xin chào thế giới tiếng Việ",
      "tiếng Việt có dấu. Xin chào thế giới ",
      "thế giới tiếng Việt có dấu. Xin chào ",
      "Xin chào thế giới tiếng Việt có dấu. ",
      " có dấu. Xin chào thế giới tiếng Việt",
      "iếng Việt có dấu.",
    ],
  },
  "emoji markdown": {
    fixed: [
      "# 🚀 中文标题\n\nbody\n\n## English Sub\n\n🚀🔥💡 tail",
    ],
    markdown: [
      "## 🚀 中文标题\n\nbody",
      "## English Sub\n\n🚀🔥💡 tail",
    ],
  },
  "oversized section": {
    fixed: [
      "## Big\nyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    ],
    markdown: [
      "## Big\n\nyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    ],
  },
  "single char": {
    fixed: [
      "x",
    ],
    markdown: [
      "x",
    ],
  },
  "empty": {
    fixed: [],
    markdown: [],
  },
  "whitespace only": {
    fixed: [],
    markdown: [],
  },
};
describe('splitters golden fixtures (BUG-001/BUG-004)', () => {
  for (const fx of FIXTURES) {
    const golden = GOLDEN[fx.name];
    it(`golden fixture exists — ${fx.name}`, () => {
      if (!golden) throw new Error(`missing golden for fixture "${fx.name}"`);
      expect(Array.isArray(golden.fixed)).toBe(true);
      expect(Array.isArray(golden.markdown)).toBe(true);
    });

    it(`splitFixed golden — ${fx.name}`, async () => {
      const js = await loadSplitters(false);
      if (!golden) throw new Error(`missing golden for fixture "${fx.name}"`);
      expect(js.splitFixed(fx.text, fx.options)).toEqual(golden.fixed);
    });

    it(`splitMarkdown golden — ${fx.name}`, async () => {
      const js = await loadSplitters(false);
      if (!golden) throw new Error(`missing golden for fixture "${fx.name}"`);
      expect(js.splitMarkdown(fx.text, fx.options)).toEqual(golden.markdown);
    });
  }
});
