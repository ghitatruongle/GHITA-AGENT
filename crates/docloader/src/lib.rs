//! ghita-docloader — document text extraction core
//! Std-only core for extracting text from documents (PDF, DOCX, HTML, plain text).
//! The addon (feature "addon") exposes napi bindings for async JS interop.
//!
//! This core provides:
//! - MIME type detection from file extension / magic bytes
//! - Plain-text extraction (always available)
//! - HTML tag stripping → readable text
//! - Stub extractors for PDF/DOCX that return metadata when full parsing
//!   libraries are not linked (the JS fallback handles those formats)

#[cfg(feature = "addon")]
// napi entry points are only referenced by the generated addon registration,
// which the test harness does not link — silence dead_code there.
#[cfg_attr(test, allow(dead_code))]
mod napi;

/// Result of loading a document.
#[derive(Debug, Clone)]
pub struct DocLoadResult {
    pub content: String,
    pub mime_type: String,
    pub size_bytes: usize,
    pub source: &'static str,
}

/// Detect MIME type from a file path extension.
pub fn detect_mime(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".docx") {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    } else if lower.ends_with(".doc") {
        "application/msword"
    } else if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html"
    } else if lower.ends_with(".md") {
        "text/markdown"
    } else if lower.ends_with(".txt") {
        "text/plain"
    } else if lower.ends_with(".json") {
        "application/json"
    } else if lower.ends_with(".csv") {
        "text/csv"
    } else if lower.ends_with(".xml") {
        "application/xml"
    } else if lower.ends_with(".rtf") {
        "application/rtf"
    } else {
        "application/octet-stream"
    }
}

/// Extract text content from raw bytes given a MIME type.
/// For HTML, strips tags. For plain text / markdown / JSON / CSV / XML, returns as-is.
/// DOCX and PDF are extracted natively when their opt-in features are on (the
/// addon enables both); without them the placeholders tell JS to take over.
pub fn extract_text(data: &[u8], mime: &str) -> String {
    match mime {
        "text/plain" | "text/markdown" | "application/json" | "text/csv" | "application/xml" => {
            String::from_utf8_lossy(data).to_string()
        }
        "text/html" => strip_html_tags(data),
        "application/pdf" => {
            #[cfg(feature = "pdf")]
            {
                match extract_pdf(data) {
                    Ok(text) => text,
                    Err(e) => format!("[PDF extraction failed: {e}]"),
                }
            }
            #[cfg(not(feature = "pdf"))]
            {
                format!(
                    "[PDF document: {} bytes — native PDF extraction requires addon or JS fallback]",
                    data.len()
                )
            }
        }
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/msword" => {
            #[cfg(feature = "docx")]
            {
                match extract_docx(data) {
                    Ok(text) => text,
                    Err(e) => format!("[DOCX extraction failed: {e}]"),
                }
            }
            #[cfg(not(feature = "docx"))]
            {
                format!(
                    "[DOCX document: {} bytes — native DOCX extraction requires addon or JS fallback]",
                    data.len()
                )
            }
        }
        _ => {
            // Try UTF-8; if valid, return it; otherwise report binary
            match std::str::from_utf8(data) {
                Ok(s) => s.to_string(),
                Err(_) => format!("[Binary content: {} bytes, MIME {}]", data.len(), mime),
            }
        }
    }
}

/// Trần kích thước entry `word/document.xml` sau giải nén (16 MiB). Đầu vào
/// là Buffer từ JS (document không tin cậy): entry khai báo lớn trong zip
/// header (zip-bomb) phải bị từ chối TRƯỚC khi giải nén vào RAM. 16 MiB gấp
/// nhiều lần tài liệu thật (văn bản trích xuất từ một file .docx thông
/// thường nằm trong vài trăm KB XML) mà vẫn chặn được phình RAM; phần đọc
/// thực tế còn bị `read_entry_capped` chốt chặn cả khi header khai nhỏ hơn
/// dữ liệu thật.
#[cfg(feature = "docx")]
const MAX_DOCX_DOCUMENT_XML_BYTES: u64 = 16 * 1024 * 1024;

/// Đọc tối đa `cap` byte từ một reader vào String. Đọc `cap + 1` byte: đủ
/// cap để phân biệt "đúng trần" với "vượt trần"; vượt → lỗi rõ ràng cùng
/// mẫu `map_err` của crate, không phân tích XML bị cắt nửa chừng. Byte
/// không phải UTF-8 → lỗi đọc như `read_to_string` trước đây.
#[cfg(feature = "docx")]
fn read_entry_capped<S: std::io::Read>(reader: &mut S, cap: u64) -> Result<String, String> {
    use std::io::Read as _;
    let mut limited = reader.take(cap + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|e| format!("docx xml read error: {e}"))?;
    if bytes.len() as u64 > cap {
        return Err(format!("docx xml entry exceeds size limit of {cap} bytes"));
    }
    String::from_utf8(bytes).map_err(|e| format!("docx xml read error: {e}"))
}

/// Extract text from a DOCX (Office Open XML) buffer: unzip
/// `word/document.xml`, concatenate `<w:t>` runs, and insert newlines at
/// paragraph boundaries. Replaces the JS latin1+regex path, which only worked
/// on STORED (uncompressed) zip entries — real documents are DEFLATE-compressed.
#[cfg(feature = "docx")]
pub fn extract_docx(data: &[u8]) -> Result<String, String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(data))
        .map_err(|e| format!("invalid docx (zip): {e}"))?;
    let xml = {
        let mut entry = archive
            .by_name("word/document.xml")
            .map_err(|e| format!("docx missing word/document.xml: {e}"))?;
        // Kiểm tra kích thước đã khai báo TRƯỚC khi đọc: header khai vượt
        // trần → từ chối ngay, không giải nén vào RAM.
        let declared = entry.size();
        if declared > MAX_DOCX_DOCUMENT_XML_BYTES {
            return Err(format!(
                "docx xml entry exceeds size limit of {MAX_DOCX_DOCUMENT_XML_BYTES} bytes (declared {declared} bytes)"
            ));
        }
        // Trần khi đọc bao luôn trường hợp header khai nhỏ hơn thực tế.
        read_entry_capped(&mut entry, MAX_DOCX_DOCUMENT_XML_BYTES)?
    };

    let mut out = String::new();
    let mut in_text_run = false;
    let mut reader = quick_xml::Reader::from_str(&xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(quick_xml::events::Event::Start(e)) => match e.name().as_ref() {
                "w:t" => in_text_run = true,
                "w:p" if !out.is_empty() && !out.ends_with('\n') => out.push('\n'),
                _ => {}
            },
            Ok(quick_xml::events::Event::End(e)) => {
                if e.name().as_ref() == "w:t" {
                    in_text_run = false;
                }
            }
            Ok(quick_xml::events::Event::Text(t)) => {
                if in_text_run {
                    let decoded = quick_xml::escape::unescape(t.as_ref())
                        .map_err(|e| format!("docx xml unescape error: {e}"))?;
                    out.push_str(&decoded);
                }
            }
            Ok(quick_xml::events::Event::GeneralRef(r)) => {
                if in_text_run {
                    if let Some(ch) = r
                        .resolve_char_ref()
                        .map_err(|e| format!("docx xml char ref error: {e}"))?
                    {
                        out.push(ch);
                    } else if let Some(value) =
                        quick_xml::escape::resolve_predefined_entity(r.as_ref())
                    {
                        out.push_str(value);
                    } else {
                        return Err(format!("docx xml unrecognized entity: {}", r.as_ref()));
                    }
                }
            }
            Ok(quick_xml::events::Event::CData(c)) => {
                if in_text_run {
                    out.push_str(c.as_ref());
                }
            }
            Ok(quick_xml::events::Event::Eof) => break,
            Err(e) => return Err(format!("docx xml parse error: {e}")),
            _ => {}
        }
        buf.clear();
    }

    Ok(out.trim().to_string())
}

/// Extract text from a PDF buffer via `pdf-extract` (lopdf-based parser).
/// Handles the common case: uncompressed and Flate-compressed content streams
/// with simple text operators. Encrypted or heavily-encoded PDFs surface a
/// descriptive error that callers turn into a skip/fallback signal.
#[cfg(feature = "pdf")]
pub fn extract_pdf(data: &[u8]) -> Result<String, String> {
    pdf_extract::extract_text_from_mem(data).map_err(|e| format!("pdf extraction error: {e}"))
}

/// Load a document from bytes + path, returning a full result.
pub fn load_document(path: &str, data: &[u8]) -> DocLoadResult {
    let mime = detect_mime(path);
    let content = extract_text(data, mime);
    DocLoadResult {
        content,
        mime_type: mime.to_string(),
        size_bytes: data.len(),
        source: "native",
    }
}

/// True when `pattern` matches `chars[start..]` (ASCII-case-insensitive).
fn starts_with_pattern(chars: &[char], start: usize, pattern: &[char]) -> bool {
    if start > chars.len() || pattern.len() > chars.len() - start {
        return false;
    }
    pattern.iter().enumerate().all(|(offset, expected)| {
        chars[start + offset].eq_ignore_ascii_case(expected)
    })
}

/// First index ≥ `start` where `pattern` matches (ASCII-case-insensitive).
fn find_pattern(chars: &[char], start: usize, pattern: &[char]) -> Option<usize> {
    if pattern.is_empty() || start > chars.len() || pattern.len() > chars.len() - start {
        return None;
    }
    (start..=chars.len() - pattern.len()).find(|&idx| starts_with_pattern(chars, idx, pattern))
}

/// Index of the `>` closing the tag that opens at `start`, honoring quoted
/// attribute values (a `>` inside quotes does not end the tag).
fn find_tag_end(chars: &[char], start: usize) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (idx, &ch) in chars.iter().enumerate().skip(start) {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '>' => return Some(idx),
            None => {}
        }
    }
    None
}

/// Find a raw-text close tag (`</script` / `</style`); the character after
/// the name must not be alphanumeric, so `</scriptx>` does not close a
/// `<script>` block.
fn find_raw_close(chars: &[char], start: usize, pattern: &[char]) -> Option<usize> {
    let mut search_from = start;
    loop {
        let close_start = find_pattern(chars, search_from, pattern)?;
        let after = close_start + pattern.len();
        if chars
            .get(after)
            .is_none_or(|ch| !ch.is_ascii_alphanumeric())
        {
            return Some(close_start);
        }
        search_from = close_start + 1;
    }
}

/// Decode HTML entities in tag-stripped text: the six named references the
/// JS fallback handles, plus decimal/hex numeric character references.
/// Invalid code points (0, surrogates, > U+10FFFF) become U+FFFD per the
/// HTML standard; unknown or malformed references stay literal.
fn decode_html_entities(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut result = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '&' {
            result.push(chars[i]);
            i += 1;
            continue;
        }
        // The farthest a well-formed reference can reach: body ≤ 32 chars.
        let last_semi = (i + 33).min(chars.len().saturating_sub(1));
        let semi = (i + 1..=last_semi).find(|&idx| chars[idx] == ';');
        let Some(semi) = semi else {
            result.push('&');
            i += 1;
            continue;
        };
        let body = &chars[i + 1..semi];
        if !body.is_empty() && body[0] == '#' {
            let (digits, radix, valid) = if body.len() >= 2 && (body[1] == 'x' || body[1] == 'X') {
                let d = &body[2..];
                (
                    d,
                    16,
                    !d.is_empty() && d.len() <= 6 && d.iter().all(|c| c.is_ascii_hexdigit()),
                )
            } else {
                let d = &body[1..];
                (
                    d,
                    10,
                    !d.is_empty() && d.len() <= 7 && d.iter().all(|c| c.is_ascii_digit()),
                )
            };
            if valid {
                let digits: String = digits.iter().collect();
                let code_point = u32::from_str_radix(&digits, radix).unwrap_or(0);
                let ch = char::from_u32(code_point)
                    .filter(|c| *c != '\0')
                    .unwrap_or('\u{fffd}');
                result.push(ch);
                i = semi + 1;
                continue;
            }
        } else if !body.is_empty()
            && body[0].is_ascii_alphabetic()
            && body.iter().all(|c| c.is_ascii_alphanumeric())
        {
            let name: String = body.iter().collect::<String>().to_ascii_lowercase();
            let decoded = match name.as_str() {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ => None,
            };
            if let Some(ch) = decoded {
                result.push(ch);
                i = semi + 1;
                continue;
            }
        }
        // Unknown/malformed reference: emit '&' literally and rescan the
        // body as ordinary text (the whole sequence is preserved).
        result.push('&');
        i += 1;
    }
    result
}

/// Strip HTML tags from raw bytes, returning readable text. Mirrors the JS
/// fallback in `packages/memory/src/track6/docloader.ts`: comments and
/// script/style blocks (including unclosed ones — the remainder is
/// dropped rather than leaked as text) are removed wholesale, remaining
/// tags become spaces, and entities are decoded only AFTER stripping so
/// `&lt;` yields literal text instead of being mistaken for markup.
/// Whitespace runs (including decoded `&nbsp;`) collapse to single spaces.
fn strip_html_tags(data: &[u8]) -> String {
    let html = String::from_utf8_lossy(data);
    let chars: Vec<char> = html.chars().collect();
    let mut stripped = String::with_capacity(html.len());
    let mut i = 0;

    while i < chars.len() {
        if starts_with_pattern(&chars, i, &['<', '!', '-', '-']) {
            match find_pattern(&chars, i + 4, &['-', '-', '>']) {
                Some(end) => {
                    stripped.push(' ');
                    i = end + 3;
                }
                // Unclosed comment swallows the rest of the document.
                None => break,
            }
            continue;
        }
        if chars[i] == '<' {
            let mut name_start = i + 1;
            let closing = chars.get(name_start) == Some(&'/');
            if closing {
                name_start += 1;
            }
            let mut name_end = name_start;
            while name_end < chars.len() && chars[name_end].is_ascii_alphabetic() {
                name_end += 1;
            }
            let name: String = chars[name_start..name_end]
                .iter()
                .collect::<String>()
                .to_ascii_lowercase();
            let Some(tag_end) = find_tag_end(&chars, i) else {
                // Unterminated tag: the rest is not readable text.
                break;
            };
            if !closing && (name == "script" || name == "style") {
                let close_pattern: Vec<char> = format!("</{name}").chars().collect();
                let Some(close_start) = find_raw_close(&chars, tag_end + 1, &close_pattern) else {
                    // Unclosed raw-text block drops the remainder.
                    break;
                };
                let Some(close_end) = find_tag_end(&chars, close_start) else {
                    break;
                };
                stripped.push(' ');
                i = close_end + 1;
                continue;
            }
            stripped.push(' ');
            i = tag_end + 1;
            continue;
        }
        stripped.push(chars[i]);
        i += 1;
    }

    let decoded = decode_html_entities(&stripped);
    let mut result = String::with_capacity(decoded.len());
    let mut last_was_space = true; // also trims leading whitespace
    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !last_was_space {
                result.push(' ');
                last_was_space = true;
            }
        } else {
            result.push(ch);
            last_was_space = false;
        }
    }
    if result.ends_with(' ') {
        result.pop();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_common_mime_types() {
        assert_eq!(detect_mime("report.pdf"), "application/pdf");
        assert_eq!(detect_mime("README.md"), "text/markdown");
        assert_eq!(detect_mime("index.html"), "text/html");
        assert_eq!(detect_mime("data.json"), "application/json");
        assert_eq!(detect_mime("notes.txt"), "text/plain");
        assert_eq!(
            detect_mime("letter.docx"),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(detect_mime("unknown.xyz"), "application/octet-stream");
    }

    #[test]
    fn extracts_plain_text_as_is() {
        let data = b"Hello world\nLine two";
        let text = extract_text(data, "text/plain");
        assert_eq!(text, "Hello world\nLine two");
    }

    #[test]
    fn strips_html_tags_to_readable_text() {
        let html = b"<html><body><h1>Title</h1><p>Hello <b>world</b></p></body></html>";
        let text = extract_text(html, "text/html");
        assert!(text.contains("Title"));
        assert!(text.contains("Hello"));
        assert!(text.contains("world"));
        assert!(!text.contains("<"));
        assert!(!text.contains(">"));
    }

    /// HTML contract parity with the JS fallback: script/style/comment
    /// bodies never leak as text, entities decode after stripping (so
    /// `&lt;` is literal text, not markup), numeric references decode,
    /// invalid code points become U+FFFD, and unknown references stay
    /// literal.
    #[test]
    fn strips_raw_blocks_and_decodes_entities() {
        let html = concat!(
            "<html><head><style>.x{color:red}SECRET_CSS</style>",
            "<script>var s='SECRET_JS';</script></head><body>",
            "<!-- SECRET_COMMENT -->",
            "<p>Fish &amp; Chips &lt;tag&gt; &quot;q&quot; &apos;a&apos;</p>",
            "<p>caf&#233; &#x1F600; bad&#0; surf&#xD800; far&#x10FFFF;</p>",
            "<p>keep &unknown; &amp-not-an-entity</p>",
            "<p title=\"a>b\">attr</p>",
            "</body></html>",
        );
        let text = extract_text(html.as_bytes(), "text/html");
        assert!(!text.contains("SECRET"), "raw block leaked: {text:?}");
        assert!(text.contains("Fish & Chips"), "named amp: {text:?}");
        assert!(
            text.contains("<tag>"),
            "decoded lt/gt are literal text: {text:?}"
        );
        assert!(text.contains("\"q\""), "quot: {text:?}");
        assert!(text.contains("'a'"), "apos: {text:?}");
        assert!(text.contains("café"), "decimal ref: {text:?}");
        assert!(text.contains('\u{1F600}'), "hex ref: {text:?}");
        assert!(
            text.contains('\u{fffd}'),
            "&#0; must become U+FFFD: {text:?}"
        );
        assert!(
            text.matches('\u{fffd}').count() >= 2,
            "surrogate ref must become U+FFFD too: {text:?}"
        );
        assert!(
            text.contains('\u{10FFFF}'),
            "max valid code point: {text:?}"
        );
        assert!(
            text.contains("&unknown;"),
            "unknown entity stays literal: {text:?}"
        );
        assert!(
            text.contains("&amp-not-an-entity"),
            "missing semicolon stays literal: {text:?}"
        );
        assert!(
            text.contains("attr"),
            "quoted > inside attribute must not end tag early: {text:?}"
        );
    }

    /// An unclosed script/style/comment drops the remainder instead of
    /// leaking its body as readable text.
    #[test]
    fn unclosed_raw_blocks_drop_the_remainder() {
        let text = extract_text(b"<p>keep</p><script>SECRET_TAIL", "text/html");
        assert_eq!(text, "keep");
        let text = extract_text(b"<p>keep</p><style>.a{}", "text/html");
        assert_eq!(text, "keep");
        let text = extract_text(b"<p>keep</p><!-- SECRET_TAIL", "text/html");
        assert_eq!(text, "keep");
    }

    #[test]
    fn pdf_handling_matches_feature_set() {
        let data = b"%PDF-1.4 fake content";
        let text = extract_text(data, "application/pdf");
        if cfg!(feature = "pdf") {
            // Native parser is active: garbage input surfaces a descriptive
            // failure instead of a placeholder.
            assert!(text.starts_with("[PDF extraction failed:"), "was: {text}");
        } else {
            assert!(text.contains("PDF document"));
            assert!(text.contains("bytes"));
        }
    }

    #[test]
    fn load_document_returns_full_result() {
        let data = b"# Heading\nSome markdown content";
        let result = load_document("test.md", data);
        assert_eq!(result.mime_type, "text/markdown");
        assert_eq!(result.source, "native");
        assert_eq!(result.size_bytes, data.len());
        assert!(result.content.contains("Heading"));
    }

    #[test]
    fn empty_input_is_safe() {
        let result = load_document("empty.txt", b"");
        assert_eq!(result.content, "");
        assert_eq!(result.mime_type, "text/plain");
    }

    #[cfg(feature = "docx")]
    fn build_test_docx(document_xml: &[u8]) -> Vec<u8> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("word/document.xml", options).unwrap();
            use std::io::Write;
            writer.write_all(document_xml).unwrap();
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[cfg(feature = "docx")]
    #[test]
    fn extract_docx_reads_deflated_runs_and_paragraphs() {
        let docx = build_test_docx(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:r><w:t>native</w:t></w:r></w:p>
    <w:p><w:r><w:t>world from &lt;DOCX&gt;</w:t></w:r></w:p>
  </w:body>
</w:document>"#,
        );
        let text = extract_docx(&docx).unwrap();
        assert_eq!(text, "Hello native\nworld from <DOCX>");
    }

    #[cfg(feature = "docx")]
    #[test]
    fn extract_docx_rejects_non_zip_input() {
        assert!(extract_docx(b"not a zip").is_err());
    }

    #[cfg(feature = "docx")]
    #[test]
    fn read_entry_capped_rejects_oversize_and_keeps_small_intact() {
        use std::io::Cursor;
        // Vượt trần khi đọc (header khai nhỏ hơn thực tế) → lỗi rõ ràng.
        let mut big = Cursor::new(vec![b'a'; 128]);
        let err = read_entry_capped(&mut big, 64).unwrap_err();
        assert!(
            err.contains("exceeds size limit"),
            "oversize must be rejected with a clear error, was: {err}"
        );
        // Đúng bằng trần → hợp lệ, nguyên vẹn.
        let mut at_cap = Cursor::new(vec![b'b'; 64]);
        assert_eq!(read_entry_capped(&mut at_cap, 64).unwrap().len(), 64);
        // Nhỏ hơn trần → nguyên vẹn từng byte.
        let mut small = Cursor::new(b"<w:p>ok</w:p>".to_vec());
        assert_eq!(read_entry_capped(&mut small, 64).unwrap(), "<w:p>ok</w:p>");
    }

    #[cfg(feature = "docx")]
    #[test]
    fn extract_docx_rejects_entry_declared_over_cap_before_reading() {
        // Entry khai báo (header) lớn hơn trần → bị từ chối trước khi đọc.
        // ZipWriter set `size` từ dữ liệu ghi thật nên entry này khai đúng
        // kích thước thực (cap + 1 byte) — đủ để kích hoạt nhánh kiểm
        // `entry.size()`; không cần chế binary zip thủ công. Dữ liệu toàn
        // byte lặp nên file nén rất nhỏ dù kích thước khai báo lớn.
        let oversize = vec![b'x'; (MAX_DOCX_DOCUMENT_XML_BYTES as usize) + 1];
        let docx = build_test_docx(&oversize);
        let err = extract_docx(&docx).unwrap_err();
        assert!(
            err.contains("exceeds size limit"),
            "declared-oversize entry must be rejected, was: {err}"
        );
        assert!(
            err.contains("declared"),
            "rejection must happen at header check, was: {err}"
        );
    }

    #[cfg(feature = "docx")]
    #[test]
    fn extract_docx_under_cap_still_parses() {
        // Tài liệu hợp lệ nhỏ (đã có ở test extraction) vẫn parse đúng
        // sau khi thêm các chốt trần.
        let docx = build_test_docx(
            br#"<w:document xmlns:w="u"><w:body><w:p><w:t>under cap</w:t></w:p></w:body></w:document>"#,
        );
        assert_eq!(extract_docx(&docx).unwrap(), "under cap");
    }

    #[cfg(all(feature = "docx", test))]
    #[test]
    fn extract_text_routes_docx_mime_to_native() {
        let docx = build_test_docx(
            br#"<w:document xmlns:w="u"><w:body><w:p><w:t>routed</w:t></w:p></w:body></w:document>"#,
        );
        let text = extract_text(
            &docx,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        );
        assert_eq!(text, "routed");
    }

    #[cfg(feature = "pdf")]
    /// Build a minimal single-page PDF with one text run. Object offsets are
    /// computed so the xref table is valid — pdf-extract parses the real
    /// structure, not a lenient fake.
    fn build_test_pdf(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 18 Tf 72 720 Td ({text}) Tj ET");
        let objects = [
            "<</Type/Catalog/Pages 2 0 R>>".to_string(),
            "<</Type/Pages/Kids[3 0 R]/Count 1>>".to_string(),
            "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>".to_string(),
            format!("<</Length {}>>\nstream\n{stream}\nendstream", stream.len()),
            "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>".to_string(),
        ];

        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, body));
        }

        let xref_pos = pdf.len();
        let mut xref = format!("xref\n0 {}\n", objects.len() + 1);
        xref.push_str("0000000000 65535 f \n");
        for offset in &offsets {
            xref.push_str(&format!("{offset:010} 00000 n \n"));
        }
        xref.push_str(&format!(
            "trailer\n<</Size {} /Root 1 0 R>>\nstartxref\n{}\n%%EOF",
            objects.len() + 1,
            xref_pos
        ));
        pdf.push_str(&xref);
        pdf.into_bytes()
    }

    #[cfg(feature = "pdf")]
    #[test]
    fn extract_pdf_reads_generated_text_page() {
        let pdf = build_test_pdf("GHITA native PDF extraction");
        let text = extract_pdf(&pdf).unwrap();
        assert!(text.contains("GHITA"), "text was: {text:?}");
        assert!(text.contains("native"), "text was: {text:?}");
        assert!(text.contains("extraction"), "text was: {text:?}");
    }

    #[cfg(feature = "pdf")]
    #[test]
    fn extract_pdf_rejects_garbage_input() {
        assert!(extract_pdf(b"this is not a pdf at all").is_err());
    }
}
