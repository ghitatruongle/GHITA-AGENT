// JS-side document loader for pdf/docx/html-readability with mime detection.
// When the native crate (crates/docloader) is available, this module delegates
// to it via @ghita/native-bridge. Otherwise, it provides a pure-JS fallback
// using text extraction heuristics.
//
// Pattern: open-agent doc_loader.rs AsyncTask napi.

import { createRequire } from 'node:module';

export interface DocLoadResult {
  content: string;
  mimeType: string;
  metadata: Record<string, unknown>;
  source: 'native' | 'js-fallback';
}

export interface DocLoaderOptions {
  maxContentSize?: number;
  extractMetadata?: boolean;
}

const MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.rtf': 'application/rtf',
};

/**
 * Detect MIME type from file extension.
 */
export function detectMimeType(filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

/**
 * Load a document and extract its text content.
 * Uses native addon when available, falls back to JS heuristics.
 */
export async function loadDocument(
  filePath: string,
  content: Buffer | string,
  options: DocLoaderOptions = {},
): Promise<DocLoadResult> {
  const mimeType = detectMimeType(filePath);
  const maxContent = options.maxContentSize ?? 1_000_000;

  // Try native addon first
  try {
    const nativeResult = await tryNativeLoad(filePath, content, mimeType);
    if (nativeResult) {
      return {
        ...nativeResult,
        mimeType,
        content: nativeResult.content.slice(0, maxContent),
        source: 'native',
      };
    }
  } catch {
    // Fall through to JS fallback
  }

  // JS fallback based on MIME type
  const textContent = extractTextFallback(content, mimeType);
  const metadata = options.extractMetadata !== false ? extractBasicMetadata(content, mimeType) : {};

  return {
    content: textContent.slice(0, maxContent),
    mimeType,
    metadata,
    source: 'js-fallback',
  };
}

declare const require: ((id: string) => unknown) | undefined;
// ESM-safe require (same pattern as semantic/rustAddon.ts): in ESM
// `typeof require` is undefined, which silently disabled the native
// docloader path entirely. Build require from the module URL; fall back
// to a real `require` only in CJS builds.
function getBridgeRequire(): ((id: string) => unknown) | null {
  try {
    return createRequire(import.meta.url);
  } catch {
    return typeof require !== 'undefined' ? require : null;
  }
}

async function tryNativeLoad(
  filePath: string,
  content: Buffer | string,
  mimeType: string,
): Promise<{ content: string; metadata: Record<string, unknown> } | null> {
  const bridgeRequire = getBridgeRequire();
  if (!bridgeRequire) return null;

  try {
    const bridge = bridgeRequire('@ghita/native-bridge') as {
      callAddon?: (addon: string, method: string, args: unknown[]) => Promise<unknown>;
    };
    if (!bridge?.callAddon) return null;

    const result = (await bridge.callAddon('docloader', 'load_document', [
      filePath,
      typeof content === 'string'
        ? Buffer.from(content).toString('base64')
        : content.toString('base64'),
      mimeType,
    ])) as { content: string; metadata: Record<string, unknown> } | null;

    return result ?? null;
  } catch {
    return null;
  }
}

function extractTextFallback(content: Buffer | string, mimeType: string): string {
  const raw = typeof content === 'string' ? content : content.toString('utf-8');

  switch (mimeType) {
    case 'text/html':
      return stripHtmlTags(raw);

    case 'text/markdown':
    case 'text/plain':
    case 'text/csv':
    case 'application/json':
    case 'application/xml':
      // As-is (mirrors the Rust core): markdown/plain text may legitimately
      // contain '<' (code samples, generics) that tag-stripping would eat.
      return raw;

    case 'application/pdf':
      // PDF binary — extract readable text segments
      return extractPdfText(raw);

    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/msword':
      // DOCX/DOC binary — extract readable text segments
      return extractBinaryText(raw);

    default:
      return extractBinaryText(raw);
  }
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(#(?:[xX][0-9a-fA-F]{1,6}|[0-9]{1,7})|[a-zA-Z][a-zA-Z0-9]{0,31});/g,
    (whole, body: string) => {
      const named: Record<string, string> = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        nbsp: ' ',
      };
      if (body.startsWith('#')) {
        const codePoint =
          body[1] === 'x' || body[1] === 'X'
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        // HTML standard: 0, surrogates, and values above U+10FFFF are all
        // parse errors replaced by U+FFFD (mirrors the Rust stripper).
        if (
          !Number.isFinite(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return '\ufffd';
        }
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return '\ufffd';
        }
      }
      return named[body.toLowerCase()] ?? whole;
    },
  );
}

function stripHtmlTags(html: string): string {
  // Drop comments first (their contents may contain tag-like text).
  let text = html.replace(/<!--[\s\S]*?-->/g, '');
  // Remove script/style blocks — an unclosed block drops the remainder,
  // matching the Rust stripper (no half-kept JS/CSS text leaking through).
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  // Replace block-level tags with newlines
  text = text.replace(/<\/?(p|div|br|h[1-6]|li|tr|td|th)[^>]*>/gi, '\n');
  // Remove remaining tags
  text = text.replace(/<[^>]+>/g, '');
  // Decode entities AFTER tag stripping so `&lt;` becomes literal '<'
  // text rather than being mistaken for markup.
  text = decodeHtmlEntities(text);
  // Collapse whitespace
  return text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPdfText(raw: string): string {
  // Heuristic: find text between stream/endstream or BT/ET markers
  const segments: string[] = [];
  const streamRegex = /stream\r?\n([\s\S]*?)endstream/gi;
  let match: RegExpExecArray | null;

  while ((match = streamRegex.exec(raw)) !== null) {
    const segment = match[1];
    if (segment && segment.length > 10) {
      // Extract parenthesized strings (PDF text objects)
      const textMatches = [...segment.matchAll(/\(([^)]+)\)/g)];
      for (const tm of textMatches) {
        if (tm[1] && tm[1].length > 1) {
          segments.push(tm[1]);
        }
      }
    }
  }

  return segments.length > 0
    ? segments.join(' ')
    : '[PDF content — native loader required for full extraction]';
}

function extractBinaryText(raw: string): string {
  // Extract printable ASCII sequences from binary content
  const segments: string[] = [];
  const printableRegex = /[\x20-\x7E]{10,}/g;
  let match: RegExpExecArray | null;

  while ((match = printableRegex.exec(raw)) !== null) {
    segments.push(match[0]);
  }

  return segments.length > 0
    ? segments.join('\n')
    : '[Binary content — native loader required for extraction]';
}

function extractBasicMetadata(content: Buffer | string, mimeType: string): Record<string, unknown> {
  const size = typeof content === 'string' ? Buffer.byteLength(content) : content.length;
  return {
    sizeBytes: size,
    mimeType,
    extractedAt: Date.now(),
  };
}
