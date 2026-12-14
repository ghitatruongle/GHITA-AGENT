//! ghita-retrieval — Text splitters for chunking
//! Replaces ingest/src/splitters.ts with native Rust implementations.
//! Provides markdown-aware, code-aware, and fixed-size splitting strategies.
//! Std-only core; the addon exposes napi bindings.

/// A chunk of text with metadata about its position in the source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    pub id: u32,
    pub text: String,
    /// Byte offset in the original document.
    pub start_offset: usize,
    /// End byte offset in the original document.
    pub end_offset: usize,
}

/// UTF-16 code-unit width of a char — JS `String.length` semantics.
fn utf16_width(c: char) -> usize {
    if (c as u32) > 0xFFFF {
        2
    } else {
        1
    }
}

/// Split markdown by headings (H1-H3), mirroring the JS reference in
/// `packages/ingest/src/splitters.ts`: headings are re-wrapped as `## `,
/// oversized sections fall back to fixed windows with `overlap`.
pub fn split_markdown(text: &str, max_chunk_size: usize, overlap: usize) -> Vec<Chunk> {
    if text.is_empty() {
        return Vec::new();
    }
    // `heading` is Some(_) iff the JS regex matched (capture may be empty
    // after trim — JS still starts a new section); truthiness checks below
    // mirror JS `current.heading` (empty string is falsy).
    let mut sections: Vec<(Option<String>, Vec<&str>)> = Vec::new();
    let mut cur_head: Option<String> = None;
    let mut cur_body: Vec<&str> = Vec::new();
    let head_truthy = |h: &Option<String>| h.as_ref().is_some_and(|s| !s.is_empty());
    for line in text.split('\n') {
        if let Some(h) = markdown_heading(line) {
            if !cur_body.is_empty() || head_truthy(&cur_head) {
                sections.push((cur_head.take(), std::mem::take(&mut cur_body)));
            }
            cur_head = Some(h);
        } else {
            cur_body.push(line);
        }
    }
    if !cur_body.is_empty() || head_truthy(&cur_head) {
        sections.push((cur_head, cur_body));
    }

    let mut chunks: Vec<Chunk> = Vec::new();
    let mut id = 0u32;
    for (heading, body) in sections {
        let body_str = body.join("\n").trim().to_string();
        let has_head = heading.as_ref().is_some_and(|s| !s.is_empty());
        if body_str.is_empty() {
            if has_head {
                chunks.push(Chunk {
                    id,
                    text: format!("## {}", heading.unwrap_or_default()),
                    start_offset: 0,
                    end_offset: 0,
                });
                id += 1;
            }
            continue;
        }
        let wrapped = match heading {
            Some(h) if !h.is_empty() => format!("## {h}\n\n{body_str}"),
            _ => body_str,
        };
        let units: usize = wrapped.chars().map(utf16_width).sum();
        if units <= max_chunk_size {
            chunks.push(Chunk {
                id,
                text: wrapped,
                start_offset: 0,
                end_offset: 0,
            });
            id += 1;
        } else {
            for s in fixed_split(&wrapped, max_chunk_size, overlap) {
                chunks.push(Chunk {
                    id,
                    text: s,
                    start_offset: 0,
                    end_offset: 0,
                });
                id += 1;
            }
        }
    }
    chunks.retain(|c| !c.text.trim().is_empty());
    chunks
}

/// JS parity for `/^(#{1,3})\s+(.+)$/` + `.trim()` on the capture.
fn markdown_heading(line: &str) -> Option<String> {
    let hashes = line.chars().take_while(|&c| c == '#').count();
    if hashes == 0 || hashes > 3 {
        return None;
    }
    let rest = &line[hashes..];
    let trimmed = rest.trim_start();
    if trimmed.len() == rest.len() {
        return None; // `\s+` requires at least one whitespace after the hashes
    }
    let h = trimmed.trim();
    // Regex matched (`.+` consumed ≥1 char); capture may trim to empty —
    // JS still treats this as a heading match with a falsy ('') heading.
    Some(h.to_string())
}

/// Split code by function/class boundaries (heuristic: lines starting with
/// common declaration keywords or closing braces followed by blank lines).
pub fn split_code(text: &str, max_chunk_size: usize) -> Vec<Chunk> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut current_start = 0usize;
    let mut current_text = String::new();
    let mut id = 0u32;

    for line in text.lines() {
        let trimmed = line.trim();
        let is_boundary = trimmed.starts_with("fn ")
            || trimmed.starts_with("function ")
            || trimmed.starts_with("def ")
            || trimmed.starts_with("class ")
            || trimmed.starts_with("export ")
            || trimmed.starts_with("pub fn ")
            || trimmed.starts_with("async fn ")
            || trimmed.starts_with("impl ");

        if is_boundary && !current_text.is_empty() {
            chunks.push(Chunk {
                id,
                text: current_text.clone(),
                start_offset: current_start,
                end_offset: current_start + current_text.len(),
            });
            id += 1;
            current_start += current_text.len();
            current_text.clear();
        }

        if !current_text.is_empty() {
            current_text.push('\n');
        }
        current_text.push_str(line);

        // Hard limit: flush if too large
        if current_text.len() >= max_chunk_size {
            chunks.push(Chunk {
                id,
                text: current_text.clone(),
                start_offset: current_start,
                end_offset: current_start + current_text.len(),
            });
            id += 1;
            current_start += current_text.len();
            current_text.clear();
        }
    }

    if !current_text.is_empty() {
        chunks.push(Chunk {
            id,
            text: current_text,
            start_offset: current_start,
            end_offset: text.len(),
        });
    }

    chunks
}

/// UTF-16 code-unit length of a string — JS `String.length` semantics
/// (mirrors the `units` accounting in `split_fixed`).
fn utf16_len(s: &str) -> usize {
    s.chars().map(utf16_width).sum()
}

/// Split text recursively — paragraphs packed into `chunk_size` windows —
/// mirroring the JS reference `splitRecursive`
/// (`packages/ingest/src/splitters.ts`):
///
/// - paragraphs are `text.split(/\n{2,}/)` pieces, each `.trim()`-ed and
///   dropped when empty (JS whitespace, see `js_trim`);
/// - a paragraph joins the buffer iff `${buffer}\n\n${paragraph}.length <=
///   chunk_size` in UTF-16 code units (JS `String.length`), so the check
///   always charges a `\n\n` separator even into an empty buffer;
/// - otherwise the buffer flushes as one chunk and the paragraph becomes
///   the new buffer — an oversized paragraph (`> chunk_size`) goes through
///   `splitFixed(paragraph, options)` (with the caller's `overlap`, clamped
///   to `chunk_size / 2` by `split_fixed`) whose pieces are rejoined with
///   `\n\n` into a SINGLE buffer chunk, so the oversized part stays one
///   chunk rather than spilling into several;
/// - the trailing buffer flushes at the end; every pushed chunk is filtered
///   on `trim().length > 0` (JS whitespace).
///
/// `chunk_size == 0` yields no chunks (JS `chunkSize <= 0`). Returned chunks
/// carry sequential ids and zero offsets, like `split_markdown`: the
/// paragraph trim/repack discards source positions.
pub fn split_recursive(text: &str, chunk_size: usize, overlap: usize) -> Vec<Chunk> {
    if chunk_size == 0 {
        return Vec::new();
    }
    let mut parts: Vec<String> = Vec::new();
    let mut buffer = String::new();
    let mut buffer_units = 0usize;
    for paragraph in split_js_paragraphs(text) {
        let paragraph_units = utf16_len(&paragraph);
        // JS: `${buffer}\n\n${paragraph}`.length — the separator is charged
        // unconditionally, even when the buffer is empty.
        if buffer_units + 2 + paragraph_units <= chunk_size {
            if buffer.is_empty() {
                buffer = paragraph;
            } else {
                buffer.push_str("\n\n");
                buffer.push_str(&paragraph);
            }
            buffer_units = utf16_len(&buffer);
        } else {
            if !buffer.is_empty() {
                parts.push(buffer);
            }
            if paragraph_units > chunk_size {
                // JS: splitFixed(paragraph, options).join('\n\n') — the
                // fixed windows (overlap included) collapse back into ONE
                // buffer chunk. `split_fixed` already filters nothing, and
                // its pieces join verbatim; the non-empty filter below
                // mirrors JS operating on the joined string.
                let pieces = fixed_split(&paragraph, chunk_size, overlap);
                buffer = pieces.join("\n\n");
            } else {
                buffer = paragraph;
            }
            buffer_units = utf16_len(&buffer);
        }
    }
    if !buffer.is_empty() {
        parts.push(buffer);
    }
    parts.retain(|p| !js_trim(p).is_empty());
    parts
        .into_iter()
        .enumerate()
        .map(|(i, text)| Chunk {
            id: i as u32,
            text,
            start_offset: 0,
            end_offset: 0,
        })
        .collect()
}

/// JS `String.prototype.trim()` — strips leading/trailing ECMAScript
/// WhiteSpace + LineTerminator chars. Rust `char::is_whitespace` covers the
/// same set plus a few extras (e.g. U+0085 NEL, U+200E/U+200F marks); the
/// divergence is accepted elsewhere in this file (`split_markdown`'s
/// `body_str` trim uses `str::trim` the same way).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace())
}

/// JS `text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)`: split on
/// runs of ≥2 `\n`, trim each piece, drop empties. A lone `\n` stays inside
/// its paragraph. (The regex counts only `\n`; `\r` is just trimmed
/// whitespace, exactly as in JS.)
fn split_js_paragraphs(text: &str) -> Vec<String> {
    let mut paragraphs = Vec::new();
    let mut start = 0usize;
    let mut run = 0usize; // consecutive '\n' ending at the current index
    for (i, c) in text.char_indices() {
        if c == '\n' {
            run += 1;
            if run == 2 && i >= 2 {
                // First separator of a run of ≥2: close the piece before
                // the run. The remaining '\n's of the run are swallowed by
                // the `run < 2` guard below (start already past them).
                let piece = js_trim(&text[start..i - 1]);
                if !piece.is_empty() {
                    paragraphs.push(piece.to_string());
                }
                start = i + 1;
            }
        } else {
            run = 0;
        }
    }
    let tail = js_trim(&text[start..]);
    if !tail.is_empty() {
        paragraphs.push(tail.to_string());
    }
    paragraphs
}

/// Split text into fixed-size windows with overlap, mirroring the JS reference:
/// sizes are UTF-16 code units (JS `String.length`), `overlap` is clamped to
/// `chunk_size / 2`, and boundaries never split a UTF-8 char / surrogate pair.
pub fn split_fixed(text: &str, chunk_size: usize, overlap: usize) -> Vec<Chunk> {
    if text.is_empty() || chunk_size == 0 {
        return Vec::new();
    }
    let overlap = overlap.min(chunk_size / 2); // JS: Math.min(overlap, floor(chunkSize/2))
    let mut chunks = Vec::new();
    let mut id = 0u32;

    // ASCII fast path: UTF-16 units == bytes == chars — plain byte slicing.
    if text.is_ascii() {
        let len = text.len();
        let mut start = 0usize;
        while start < len {
            let end = (start + chunk_size).min(len);
            chunks.push(Chunk {
                id,
                text: text[start..end].to_string(),
                start_offset: start,
                end_offset: end,
            });
            id += 1;
            if end >= len {
                break;
            }
            start = end - overlap;
        }
        return chunks;
    }

    // Non-ASCII: stream char_indices, slice the source by byte offsets, and
    // keep only the current window's chars for the overlap rewind. No
    // whole-input Vec<char>.
    let mut window: Vec<(usize, usize)> = Vec::new(); // (byte_start, utf16_width)
    let mut chunk_start = 0usize;
    let mut units = 0usize;
    for (bi, c) in text.char_indices() {
        let w = utf16_width(c);
        if units + w > chunk_size && units > 0 {
            chunks.push(Chunk {
                id,
                text: text[chunk_start..bi].to_string(),
                start_offset: chunk_start,
                end_offset: bi,
            });
            id += 1;
            // Rewind: keep trailing chars whose widths sum to ≤ overlap.
            let mut kept_units = 0usize;
            let mut cut = window.len();
            while cut > 0 {
                let pw = window[cut - 1].1;
                if kept_units + pw > overlap {
                    break;
                }
                kept_units += pw;
                cut -= 1;
            }
            chunk_start = window.get(cut).map_or(bi, |&(b, _)| b);
            units = kept_units;
            window.drain(..cut);
        }
        window.push((bi, w));
        units += w;
    }
    if units > 0 {
        let end = text.len();
        chunks.push(Chunk {
            id,
            text: text[chunk_start..end].to_string(),
            start_offset: chunk_start,
            end_offset: end,
        });
    }
    chunks
}

/// Internal helper: split text into fixed-size pieces (delegates to the
/// boundary-safe `split_fixed`).
fn fixed_split(text: &str, max_size: usize, overlap: usize) -> Vec<String> {
    split_fixed(text, max_size, overlap)
        .into_iter()
        .map(|c| c.text)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_splits_by_headings() {
        let md = "## Section A\nContent A\n\n## Section B\nContent B\n";
        let chunks = split_markdown(md, 1000, 100);
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].text.contains("Section A"));
        assert!(chunks[1].text.contains("Section B"));
    }

    #[test]
    fn markdown_oversized_chunks_are_split() {
        let long = format!("## Big\n{}", "x".repeat(2000));
        let chunks = split_markdown(&long, 500, 100);
        assert!(chunks.len() >= 4);
    }

    #[test]
    fn code_splits_at_function_boundaries() {
        let code = "fn foo() {\n  bar();\n}\n\nfn baz() {\n  qux();\n}\n";
        let chunks = split_code(code, 50);
        assert!(chunks.len() >= 2);
    }

    #[test]
    fn fixed_split_with_overlap() {
        // JS parity: break when end reaches text end (no trailing partial step)
        let text = "abcdefghij";
        let chunks = split_fixed(text, 5, 2);
        assert_eq!(chunks.len(), 3); // [abcde, defgh, ghij]
        assert_eq!(chunks[0].text, "abcde");
        assert_eq!(chunks[1].text, "defgh");
        assert_eq!(chunks[2].text, "ghij");
    }

    #[test]
    fn empty_input_returns_empty() {
        assert!(split_markdown("", 100, 100).is_empty());
        assert!(split_code("", 100).is_empty());
        assert!(split_fixed("", 100, 0).is_empty());
        assert!(split_recursive("", 100, 0).is_empty());
    }

    // ── split_recursive: JS parity with `splitRecursive` in
    //    packages/ingest/src/splitters.ts (paragraphs → fixed fallback) ──

    fn texts(chunks: &[Chunk]) -> Vec<&str> {
        chunks.iter().map(|c| c.text.as_str()).collect()
    }

    #[test]
    fn recursive_packs_paragraphs_into_one_chunk() {
        // buffer + '\n\n' + next fits within chunk_size → single chunk,
        // paragraphs rejoined with '\n\n'.
        let chunks = split_recursive("para one\n\npara two\n\npara three", 1200, 100);
        assert_eq!(texts(&chunks), vec!["para one\n\npara two\n\npara three"]);
        assert_eq!(chunks[0].id, 0);
    }

    #[test]
    fn recursive_flushes_buffer_when_next_paragraph_overflows() {
        // 'aaaa' (4) doesn't fit after 'bbbb' (4 + 2 sep + 4 = 10 > 8) —
        // JS flushes the buffer and starts a new one with 'aaaa'.
        let chunks = split_recursive("bbbb\n\naaaa", 8, 0);
        assert_eq!(texts(&chunks), vec!["bbbb", "aaaa"]);
        assert_eq!(chunks[1].id, 1);
    }

    #[test]
    fn recursive_oversized_paragraph_rejoins_fixed_pieces_into_one_chunk() {
        // JS: paragraph.length > chunkSize → splitFixed(...).join('\n\n') as
        // ONE buffer — 30 x's at chunk 10/overlap 0 → 3 fixed pieces rejoined
        // into a single 32-unit chunk (NOT 3 separate chunks).
        let text = "x".repeat(30);
        let chunks = split_recursive(&text, 10, 0);
        assert_eq!(
            texts(&chunks),
            vec!["xxxxxxxxxx\n\nxxxxxxxxxx\n\nxxxxxxxxxx"]
        );
    }

    #[test]
    fn recursive_oversized_paragraph_uses_overlap_windows() {
        // splitFixed('x'*25, chunk 10, overlap 2) → windows step 8:
        // [0..10]=10x, [8..18]=10x, [16..25]=9x → rejoined with '\n\n'.
        let text = "x".repeat(25);
        let chunks = split_recursive(&text, 10, 2);
        assert_eq!(
            texts(&chunks),
            vec!["xxxxxxxxxx\n\nxxxxxxxxxx\n\nxxxxxxxxx"]
        );
    }

    #[test]
    fn recursive_buffer_flushes_before_oversized_paragraph() {
        // 'short' flushes first; the oversized paragraph becomes the buffer
        // (split_fixed pieces joined), then 'tail' cannot join it
        // (32 + 2 + 4 > 10) so it flushes as its own chunk.
        let text = format!("short\n\n{}\n\ntail", "x".repeat(30));
        let chunks = split_recursive(&text, 10, 0);
        assert_eq!(
            texts(&chunks),
            vec!["short", "xxxxxxxxxx\n\nxxxxxxxxxx\n\nxxxxxxxxxx", "tail"]
        );
    }

    #[test]
    fn recursive_splits_on_blank_line_runs_and_trims_paragraphs() {
        // /\n{2,}/: runs of 3-4 newlines are one separator; each paragraph
        // is trimmed; a single '\n' stays inside its paragraph.
        let text = "  first para  \n\n\nsecond\nline\n\n\n\nthird  ";
        let chunks = split_recursive(text, 1200, 100);
        assert_eq!(texts(&chunks), vec!["first para\n\nsecond\nline\n\nthird"]);
    }

    #[test]
    fn recursive_whitespace_only_input_returns_empty() {
        assert!(split_recursive("   \n\n\t \n\n  ", 1200, 100).is_empty());
        assert!(split_recursive("\n\n\n", 1200, 100).is_empty());
    }

    #[test]
    fn recursive_zero_chunk_size_returns_empty() {
        // JS: chunkSize <= 0 → []
        assert!(split_recursive("hello\n\nworld", 0, 100).is_empty());
    }

    #[test]
    fn recursive_single_newline_stays_in_paragraph() {
        let chunks = split_recursive("line one\nline two", 1200, 100);
        assert_eq!(texts(&chunks), vec!["line one\nline two"]);
    }

    #[test]
    fn recursive_length_is_utf16_like_js() {
        // '🚀' is 2 UTF-16 units: buffer '' + '\n\n' + '🚀🚀' = 2+4 = 6 units
        // fits chunk 6; the second '🚀🚀' would need 6 + 2 + 4 = 12 > 6 → flush.
        // (Byte length is 8 per emoji, so byte-counting would differ.)
        let chunks = split_recursive("🚀🚀\n\n🚀🚀", 6, 0);
        assert_eq!(texts(&chunks), vec!["🚀🚀", "🚀🚀"]);
    }

    #[test]
    fn recursive_empty_buffer_check_charges_separator_like_js() {
        // JS checks '\n\n' + paragraph even with an EMPTY buffer:
        // 'aaaa' at chunk 5 → 0 + 2 + 4 = 6 > 5, so it takes the else
        // branch — but paragraph.length (4) is NOT > chunkSize (5), so the
        // buffer becomes the paragraph verbatim (one chunk, no fixed split).
        let chunks = split_recursive("aaaa", 5, 0);
        assert_eq!(texts(&chunks), vec!["aaaa"]);
    }

    #[test]
    fn chunk_offsets_are_correct() {
        let text = "Hello World";
        let chunks = split_fixed(text, 5, 0);
        assert_eq!(chunks[0].start_offset, 0);
        assert_eq!(chunks[0].end_offset, 5);
        assert_eq!(chunks[1].start_offset, 5);
        assert_eq!(chunks[1].end_offset, 10);
        assert_eq!(chunks[2].start_offset, 10);
        assert_eq!(chunks[2].end_offset, 11);
    }

    // ── BUG-001 (v1.2.0-demo1): UTF-8 boundary + JS-parity semantics ──────

    #[test]
    fn fixed_split_cjk_no_panic_and_respects_char_count() {
        let cjk = "中文测试：中文文本的中文分词与拆分处理。";
        let text = cjk.repeat(50);
        let chunks = split_fixed(&text, 40, 4);
        assert!(chunks.len() > 1);
        for c in &chunks {
            assert!(c.text.chars().count() <= 40, "chunk exceeds 40 chars");
        }
        assert!(chunks[0].text.starts_with("中文测试：中"));
    }

    #[test]
    fn fixed_split_overlap_clamped_to_half_like_js() {
        // JS: overlap = Math.min(overlap, floor(chunkSize / 2))
        let text = "x".repeat(100);
        let clamped = split_fixed(&text, 10, 100);
        let explicit = split_fixed(&text, 10, 5);
        assert_eq!(clamped.len(), explicit.len());
    }

    #[test]
    fn fixed_split_very_long_line_count_matches_js() {
        // JS: 'x'*10000, chunkSize 500, overlap 100 → 25 parts
        let text = "x".repeat(10_000);
        let chunks = split_fixed(&text, 500, 100);
        assert_eq!(chunks.len(), 25);
    }

    #[test]
    fn fixed_split_single_char() {
        let chunks = split_fixed("x", 1200, 100);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].text, "x");
    }

    // ── BUG-004 (v1.2.0-demo1): markdown must mirror JS H1-H3 + `## ` wrap ──

    #[test]
    fn markdown_h1_heading_wrapped_like_js() {
        let chunks = split_markdown("# Title\n\npara one\n\n## Sub\n\npara two", 1200, 100);
        assert!(
            chunks.iter().any(|c| c.text.starts_with("## Title")),
            "expected `## Title` wrap, got {:?}",
            chunks.iter().map(|c| &c.text).collect::<Vec<_>>()
        );
    }

    #[test]
    fn markdown_emoji_and_cjk_headings_intact() {
        let cjk = "中文测试：中文文本的中文分词与拆分处理。";
        let emoji = "🚀🔥💡 test with emoji mixed 中文字符 émojis 🎉";
        let md = format!("# 🚀 中文标题\n\n{cjk}\n\n## English Sub\n\n{emoji}");
        let chunks = split_markdown(&md, 1200, 100);
        assert!(chunks.iter().any(|c| c.text.contains("🚀 中文标题")));
        assert!(chunks.iter().any(|c| c.text.contains(emoji)));
    }

    #[test]
    fn markdown_h4_is_not_a_heading() {
        let chunks = split_markdown("#### not heading\nbody", 1200, 100);
        assert_eq!(chunks.len(), 1);
        assert!(chunks[0].text.starts_with("#### not heading"));
    }

    #[test]
    fn markdown_empty_body_keeps_heading_only_part() {
        let chunks = split_markdown("## Solo\n\n## Next\nbody", 1200, 100);
        assert!(chunks.iter().any(|c| c.text == "## Solo"));
    }

    #[test]
    fn markdown_single_char() {
        let chunks = split_markdown("x", 1200, 100);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].text, "x");
    }

    #[test]
    fn markdown_whitespace_only_heading_matches_js() {
        // '##   ' → JS regex matches with capture trimming to '' (falsy):
        // it starts a section but contributes no heading text.
        let chunks = split_markdown("##   \ncontent after empty heading", 1200, 100);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].text, "content after empty heading");
    }

    #[test]
    fn markdown_oversized_section_uses_overlap_step() {
        let body = "y".repeat(2500);
        let md = format!("## Big\n{body}");
        let chunks = split_markdown(&md, 1000, 100);
        // wrapped = "## Big\n" + 2500 y's = 2507 units → fixed split step 900
        assert!(chunks.len() >= 3);
        for c in &chunks {
            assert!(c.text.chars().count() <= 1000);
        }
    }
}
