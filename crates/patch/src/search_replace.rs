//! Port thuần của `matchSearch` (packages/ai-engine/src/tools/search-replace.ts:168)
//! kèm tầng fuzzy của search-replace-fuzzy.ts (banded Levenshtein + các guard chi phí).
//!
//! Ngữ nghĩa giữ nguyên TS: thử dần exact → ellipsis → strip-blank-first-line →
//! strip-whitespace → fuzzy ≥0.95 unique; dừng ở mức khớp đầu tiên; không khớp
//! thì `None` — không đoán bừa (thay nhầm tệ hơn không thay).
//!
//! Khác biệt biểu diễn đã cân nhắc để giữ parity:
//! - JS index theo đơn vị UTF-16; Rust index theo byte của UTF-8. Với needle/haystack
//!   UTF-8 hợp lệ, vị trí khớp dạng chuỗi là như nhau; các phép "đi bộ" byte chỉ
//!   dừng ở biên ký tự (sau `\n` / đầu chuỗi / cuối chuỗi) nên slice luôn hợp lệ.
//! - `String.prototype.trim()` + regex `\s` dùng tập WhiteSpace+LineTerminator của
//!   ECMAScript — KHÔNG dùng `char::is_whitespace` của Rust (tập Unicode khác:
//!   thừa U+0085, thiếu U+FEFF). Xem [`is_js_whitespace`].
//! - Độ dài trong fuzzy tính theo `char` (scalar), TS tính theo UTF-16 code unit:
//!   giống hệt với nội dung BMP/ASCII; nội dung astral có thể lệch rất nhẹ ở ngưỡng.

use std::collections::HashSet;

/// Ngưỡng fuzzy của tầng cuối (search-replace-fuzzy.ts:20).
pub const DEFAULT_FUZZY_THRESHOLD: f64 = 0.95;
/// Ngưỡng did-you-mean (search-replace-fuzzy.ts:22) — chỉ dùng trong resolve_fuzzy.
pub const NEAREST_REPORT_THRESHOLD: f64 = 0.8;
/// Số ứng viên tối đa ghi nhận (search-replace-fuzzy.ts:24).
pub const MAX_RECORDED_MATCHES: usize = 5;
/// Trần chi phí: khối tìm > 200 dòng → bỏ tầng fuzzy (search-replace-fuzzy.ts:26).
pub const MAX_SEARCH_LINES: usize = 200;
/// Trần chi phí: file > 20k dòng → bỏ tầng fuzzy (search-replace-fuzzy.ts:28).
pub const MAX_CONTENT_LINES: usize = 20000;
/// Tỷ lệ dòng khớp-trim tối thiểu để window được vào DP (search-replace-fuzzy.ts:30).
pub const PREFILTER_LINE_RATIO: f64 = 0.5;
/// Trần tổng ô DP cho một lần quét (search-replace-fuzzy.ts:32).
pub const CELL_BUDGET_PER_SCAN: usize = 2_000_000;

/// Chiến lược khớp — tương ứng `MatchStrategy` ở search-replace.ts:33-38.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchStrategy {
    Exact,
    StripWhitespace,
    StripBlankFirstLine,
    Ellipsis,
    Fuzzy,
}

impl MatchStrategy {
    /// Tên đúng chuỗi TS trả về cho model/UI.
    pub fn as_str(&self) -> &'static str {
        match self {
            MatchStrategy::Exact => "exact",
            MatchStrategy::StripWhitespace => "strip-whitespace",
            MatchStrategy::StripBlankFirstLine => "strip-blank-first-line",
            MatchStrategy::Ellipsis => "ellipsis",
            MatchStrategy::Fuzzy => "fuzzy",
        }
    }
}

/// Kết quả khớp — tương ứng `SearchMatch` (search-replace.ts:40-46).
#[derive(Debug, Clone, PartialEq)]
pub struct SearchMatch {
    /// Đoạn thực sự nằm trong file.
    pub text: String,
    pub strategy: MatchStrategy,
    /// Điểm sim khi khớp nhờ tầng fuzzy (0.95–<1.0); tầng khác luôn `None`.
    pub sim: Option<f64>,
}

/// Một ứng viên fuzzy — tương ứng `FuzzyCandidate` (search-replace-fuzzy.ts:111-117).
#[derive(Debug, Clone, PartialEq)]
pub struct FuzzyCandidate {
    /// Đoạn trọn cửa sổ trong file.
    pub text: String,
    /// Chỉ số dòng 0-based của cửa sổ trong file.
    pub line_index: usize,
    pub sim: f64,
}

/// Kết quả phân loại fuzzy — tương ứng `FuzzyResolution` (search-replace-fuzzy.ts:172-175).
#[derive(Debug, Clone, PartialEq)]
pub enum FuzzyResolution {
    Unique(FuzzyCandidate),
    Ambiguous(Vec<FuzzyCandidate>),
    None { nearest: Vec<FuzzyCandidate> },
}

/// Tập khoảng trắng ECMAScript (WhiteSpace + LineTerminator) — đúng tập mà
/// `String.prototype.trim()` và regex `\s` của JS dùng. Rust `char::is_whitespace`
/// dùng thuộc tính Unicode White_Space nên KHÔNG tương đương (thừa U+0085 NEL,
/// thiếu U+FEFF...).
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `s.trim()` của JS.
fn trim_js(s: &str) -> &str {
    let start = s
        .char_indices()
        .find(|(_, c)| !is_js_whitespace(*c))
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    let end = s
        .char_indices()
        .rev()
        .find(|(_, c)| !is_js_whitespace(*c))
        .map(|(i, c)| i + c.len_utf8())
        .unwrap_or(0);
    if start >= end { "" } else { &s[start..end] }
}

/// `s.trimStart()` của JS.
fn trim_js_start(s: &str) -> &str {
    let start = s
        .char_indices()
        .find(|(_, c)| !is_js_whitespace(*c))
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    &s[start..]
}

/// search-replace.ts:81-85 — có dòng nào là dấu lược bỏ "..." không.
fn has_ellipsis(text: &str) -> bool {
    text.split('\n').any(|l| {
        let t = trim_js(l);
        t == "..." || t == "…" || trim_js_start(l).starts_with("... ")
    })
}

/// search-replace.ts:88-101 — mở rộng "..." thành phần còn thiếu từ nội dung gốc.
fn expand_ellipsis(file_content: &str, search: &str) -> Option<String> {
    let lines: Vec<&str> = file_content.split('\n').collect();
    let head = search.split('\n').next().unwrap_or("");
    let tail = search.split('\n').next_back().unwrap_or("");
    let head_idx = lines.iter().position(|l| trim_js(l) == trim_js(head))?;
    let tail_idx = if !tail.is_empty() && tail != head {
        lines.iter().position(|l| trim_js(l) == trim_js(tail))?
    } else {
        head_idx
    };
    // Đuôi nằm TRƯỚC đầu (khối lệch/ngược) → slice rỗng, mà rỗng khớp mọi nơi — từ chối.
    if tail_idx < head_idx {
        return None;
    }
    let expanded = lines[head_idx..=tail_idx].join("\n");
    if expanded.is_empty() {
        None
    } else {
        Some(expanded)
    }
}

/// search-replace.ts:104-123 — khớp bỏ khoảng trắng thụt đầu (giữ nguyên phần còn lại).
fn strip_leading_whitespace_match(content: &str, search: &str) -> Option<String> {
    let needle_owned: String = search
        .split('\n')
        .map(trim_js)
        .collect::<Vec<_>>()
        .join("\n");
    let needle = trim_js(&needle_owned);
    if needle.is_empty() {
        return None;
    }
    let i = content.find(needle)?;
    let bytes = content.as_bytes();
    // Nới rộng về đầu dòng để lấy đúng khoảng trắng thật của file. `start` dừng
    // ở đầu chuỗi hoặc ngay sau một byte '\n' nên luôn là biên ký tự.
    let mut start = i;
    while start > 0 && bytes[start - 1] != b'\n' {
        start -= 1;
    }
    let mut end = i + needle.len();
    while end < bytes.len() && bytes[end] != b'\n' {
        end += 1;
    }
    Some(content[start..end].to_string())
}

/// Phần sau tiền tố khớp regex `/^\s*\n/` của JS (search-replace.ts:127).
/// `\s*` ăn tham lam rồi nhả lại để `\n` khớp được: tiền tố bị cắt tới hết
/// dấu '\n' CUỐI CÙNG trong đoạn khoảng trắng đầu chuỗi. Không có '\n' nào
/// trong đoạn đó → regex không khớp → `None`.
fn strip_first_blank_line(search: &str) -> Option<&str> {
    let mut last_nl_end: Option<usize> = None;
    for (i, c) in search.char_indices() {
        if is_js_whitespace(c) {
            if c == '\n' {
                last_nl_end = Some(i + 1);
            }
        } else {
            break;
        }
    }
    last_nl_end.map(|end| &search[end..])
}

/// search-replace.ts:126-130 — bỏ dòng trống ở đầu mẫu tìm kiếm.
fn strip_blank_first_line_match(content: &str, search: &str) -> Option<String> {
    let stripped = strip_first_blank_line(search)?;
    match_search(content, stripped).map(|m| m.text)
}

/// search-replace.ts:137-155 — nới một vị trí khớp ra thành dòng trọn vẹn,
/// giữ nguyên thụt đầu của file. `at`/`len` là byte offset (JS là UTF-16 unit);
/// điểm dừng đều ở biên ký tự nên slice an toàn.
fn expand_to_whole_lines(content: &str, at: usize, len: usize) -> String {
    let bytes = content.as_bytes();
    // Chỉ bỏ khoảng trắng ở ĐẦU. Nếu bỏ cả ở CUỐI thì mẫu kết thúc bằng `\n`
    // (trường hợp xoá cả dòng) sẽ mất dấu xuống dòng và để lại dòng trống.
    let mut head = at;
    while head < at + len {
        match content[head..].chars().next() {
            Some(c) if is_js_whitespace(c) => head += c.len_utf8(),
            _ => break,
        }
    }
    let mut start = head;
    while start > 0 && bytes[start - 1] != b'\n' {
        start -= 1;
    }
    // Mẫu đã kết thúc bằng newline thì dừng đúng ở đó, KHÔNG nới sang dòng kế.
    if len > 0 && bytes[at + len - 1] == b'\n' {
        return content[start..at + len].to_string();
    }
    let mut end = at + len;
    while end < bytes.len() && bytes[end] != b'\n' {
        end += 1;
    }
    content[start..end].to_string()
}

/// search-replace.ts:158-162 — khớp có nằm trọn theo dòng không.
fn is_line_aligned(content: &str, at: usize, len: usize) -> bool {
    let bytes = content.as_bytes();
    let starts_line = at == 0 || bytes[at - 1] == b'\n';
    let ends_line = at + len == content.len() || bytes[at + len] == b'\n';
    starts_line && ends_line
}

/// `[A-Za-z0-9_$]` trên một byte — byte của ký tự đa byte đều ≥ 0x80 nên verdict
/// trùng với kiểm tra trên UTF-16 unit của JS.
fn is_mid_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

/// Tìm needle (byte) từ vị trí `from` — bản byte của `indexOf(needle, from)`.
fn find_from(bytes: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > bytes.len() {
        return None;
    }
    bytes[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| from + p)
}

/// Levenshtein banded (Ukkonen, dải |i − j| ≤ maxDist) — port của
/// bandedDistance ở search-replace-fuzzy.ts:72-109. Trả khoảng cách thật nếu
/// ≤ maxDist, ngược lại `None` (−1 trong TS). Early-exit khi row-min vượt maxDist.
fn banded_distance(a: &[char], b: &[char], max_dist: usize) -> Option<usize> {
    let la = a.len();
    let lb = b.len();
    if la.abs_diff(lb) > max_dist {
        return None;
    }
    if la == 0 || lb == 0 {
        return if la.max(lb) <= max_dist {
            Some(la.max(lb))
        } else {
            None
        };
    }
    const INF: usize = usize::MAX / 4;
    fn at(buf: &[usize], idx: i64, width: usize) -> usize {
        if idx >= 0 && (idx as usize) < width {
            buf[idx as usize]
        } else {
            INF
        }
    }
    let width = 2 * max_dist + 1;
    // Buffer band-relative: prev[k] = giá trị ô (i−1, prevLo + k).
    let mut prev = vec![INF; width];
    let mut prev_lo: i64 = 0;
    // Row 0: dist(0, j) = j, các ô j ∈ [0, maxDist] nằm trong dải.
    for (j, cell) in prev.iter_mut().take(lb.min(max_dist) + 1).enumerate() {
        *cell = j;
    }
    for i in 1..=la {
        let j_lo = (i as i64 - max_dist as i64).max(0) as usize;
        let j_hi = (i + max_dist).min(lb);
        if j_lo > j_hi {
            return None;
        }
        let mut cur = vec![INF; width];
        let mut row_min = INF;
        for j in j_lo..=j_hi {
            let up = at(&prev, j as i64 - prev_lo, width);
            let diag = at(&prev, j as i64 - 1 - prev_lo, width);
            let left = if j > j_lo { cur[j - 1 - j_lo] } else { INF };
            // j == 0: TS so với b.charCodeAt(-1) = undefined → luôn khác → cost 1.
            let cost = if j == 0 || a[i - 1] != b[j - 1] { 1 } else { 0 };
            let v = (up + 1).min(left + 1).min(diag + cost);
            cur[j - j_lo] = v;
            if v < row_min {
                row_min = v;
            }
        }
        // Early exit: cả hàng đều vượt maxDist → kết quả chắc chắn > maxDist.
        if row_min > max_dist {
            return None;
        }
        prev = cur;
        prev_lo = j_lo as i64;
    }
    let final_dist = at(&prev, lb as i64 - prev_lo, width);
    if final_dist <= max_dist {
        Some(final_dist)
    } else {
        None
    }
}

/// Levenshtein similarity 1 - dist/max(len) — port của `similarity`
/// (search-replace-fuzzy.ts:34-64), dùng cho chuỗi nhỏ/test. TS đo theo UTF-16
/// code unit, bản này đo theo `char`: giống hệt với nội dung BMP/ASCII.
pub fn similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    let la = av.len();
    let lb = bv.len();
    if la == 0 || lb == 0 {
        return 0.0;
    }
    // 0.95 sim không thể tồn tại khi chênh độ dài > 5%; 0.35 là biên an toàn
    // để đường did-you-mean (0.8) vẫn qua pre-filter trước khi tính ma trận.
    if la.abs_diff(lb) as f64 / la.max(lb) as f64 > 0.35 {
        return 0.0;
    }
    let mut prev: Vec<usize> = (0..=lb).collect();
    let mut cur = vec![0usize; lb + 1];
    for i in 1..=la {
        cur[0] = i;
        for j in 1..=lb {
            let cost = if av[i - 1] == bv[j - 1] { 0 } else { 1 };
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    1.0 - prev[lb] as f64 / la.max(lb) as f64
}

/// Trượt cửa sổ theo số dòng của search qua các dòng file — port của
/// `findFuzzyCandidates` (search-replace-fuzzy.ts:124-170). 3 tầng lọc chi phí:
/// sound prune theo độ dài → line-match prefilter → banded DP với trần ô DP.
pub fn find_fuzzy_candidates(
    content: &str,
    search: &str,
    threshold: f64,
    max: usize,
) -> Vec<FuzzyCandidate> {
    if trim_js(search).is_empty() {
        return Vec::new();
    }
    let content_lines: Vec<&str> = content.split('\n').collect();
    let search_lines: Vec<&str> = search.split('\n').collect();
    if search_lines.len() > MAX_SEARCH_LINES {
        return Vec::new();
    }
    if content_lines.len() > MAX_CONTENT_LINES {
        return Vec::new();
    }
    let span = search_lines.len();
    // Set dòng-trim của search cho prefilter O(1)/dòng.
    let search_trimmed: HashSet<&str> = search_lines.iter().map(|l| trim_js(l)).collect();
    let search_chars: Vec<char> = search.chars().collect();
    let lb = search_chars.len();

    let mut out: Vec<FuzzyCandidate> = Vec::new();
    let mut budget = CELL_BUDGET_PER_SCAN;
    let mut i = 0usize;
    while i + span <= content_lines.len() {
        let window = content_lines[i..i + span].join("\n");
        if window == search {
            // exact đã xử lý ở tầng trước
            i += 1;
            continue;
        }
        let window_chars: Vec<char> = window.chars().collect();
        let la = window_chars.len();
        let max_len = la.max(lb);
        let max_dist = ((1.0 - threshold) * max_len as f64).ceil() as usize;
        // (1) Sound prune: distance ≥ |lenA − lenB|.
        if la.abs_diff(lb) > max_dist {
            i += 1;
            continue;
        }
        // (2) Line-match prefilter: đếm dòng khớp-trim theo vị trí.
        let mut matched_lines = 0usize;
        for k in 0..span {
            if search_trimmed.contains(trim_js(content_lines[i + k])) {
                matched_lines += 1;
            }
        }
        if matched_lines as f64 / (span as f64) < PREFILTER_LINE_RATIO {
            i += 1;
            continue;
        }
        // (3) Budget guard: trần tổng ô DP của cả lần quét.
        let cost = la.min(lb) * (2 * max_dist + 1);
        if cost > budget {
            break; // bail trung thực — phần còn lại bỏ qua
        }
        budget -= cost;
        if let Some(dist) = banded_distance(&window_chars, &search_chars, max_dist) {
            let sim = 1.0 - dist as f64 / max_len as f64;
            if sim >= threshold {
                out.push(FuzzyCandidate {
                    text: window,
                    line_index: i,
                    sim,
                });
                if out.len() >= max * 3 {
                    break;
                }
            }
        }
        i += 1;
    }
    out.sort_by(|x, y| {
        y.sim
            .partial_cmp(&x.sim)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out.truncate(max);
    out
}

/// Điểm vào duy nhất cho tầng fuzzy — port của `resolveFuzzy`
/// (search-replace-fuzzy.ts:181-191): unique → áp kèm cảnh báo ở tầng trên;
/// ambiguous → không đoán; none → nêu gần khớp nhất cho lỗi did-you-mean.
pub fn resolve_fuzzy(content: &str, search: &str, threshold: f64) -> FuzzyResolution {
    let cands = find_fuzzy_candidates(content, search, threshold, MAX_RECORDED_MATCHES);
    match cands.len() {
        1 => FuzzyResolution::Unique(cands.into_iter().next().unwrap()),
        0 => FuzzyResolution::None {
            nearest: find_fuzzy_candidates(
                content,
                search,
                NEAREST_REPORT_THRESHOLD,
                MAX_RECORDED_MATCHES,
            ),
        },
        _ => FuzzyResolution::Ambiguous(cands),
    }
}

/// Tìm mẫu trong nội dung, thử dần từ chính xác tới mơ hồ — port của
/// `matchSearch` (search-replace.ts:168-215). Trả `None` nếu không khớp —
/// KHÔNG đoán bừa, vì thay nhầm còn tệ hơn không thay.
pub fn match_search(content: &str, search: &str) -> Option<SearchMatch> {
    // 1. Khớp thẳng. Nếu nó nằm giữa dòng (model quên thụt đầu) thì nới ra
    //    cả dòng để giữ nguyên thụt đầu của file khi thay. Ưu tiên chỗ khớp
    //    TRỌN DÒNG; chỗ khớp giữa token (vd "xreturn") là chỗ sai — nới ra cả
    //    dòng sẽ xoá nhầm định danh, nên chỉ dùng khi không còn lựa chọn nào.
    if content.contains(search) {
        let bytes = content.as_bytes();
        let mut occurrences: Vec<usize> = Vec::new();
        if search.is_empty() {
            // JS: indexOf("", i+1) ở từng vị trí UTF-16; Rust: mọi biên ký tự.
            occurrences.extend(content.char_indices().map(|(i, _)| i));
            occurrences.push(content.len());
        } else {
            let mut from = 0usize;
            while let Some(p) = find_from(bytes, search.as_bytes(), from) {
                occurrences.push(p);
                from = p + 1;
            }
        }
        let mut aligned: Option<usize> = None;
        let mut plain: Option<usize> = None;
        for &i in &occurrences {
            if aligned.is_none() && is_line_aligned(content, i, search.len()) {
                aligned = Some(i);
            }
            let mid_token = i > 0 && is_mid_token_byte(bytes[i - 1]);
            if plain.is_none() && !mid_token {
                plain = Some(i);
            }
        }
        let at = aligned.or(plain).unwrap_or(occurrences[0]);
        if is_line_aligned(content, at, search.len()) {
            return Some(SearchMatch {
                text: search.to_string(),
                strategy: MatchStrategy::Exact,
                sim: None,
            });
        }
        return Some(SearchMatch {
            text: expand_to_whole_lines(content, at, search.len()),
            strategy: MatchStrategy::StripWhitespace,
            sim: None,
        });
    }

    // 2. Dấu "..." — model nhớ đại ý nhưng quên các dòng ở giữa.
    if has_ellipsis(search)
        && let Some(expanded) = expand_ellipsis(content, search)
        && content.contains(&expanded)
    {
        return Some(SearchMatch {
            text: expanded,
            strategy: MatchStrategy::Ellipsis,
            sim: None,
        });
    }

    // 3. Thừa dòng trống ở đầu mẫu.
    if let Some(text) = strip_blank_first_line_match(content, search) {
        return Some(SearchMatch {
            text,
            strategy: MatchStrategy::StripBlankFirstLine,
            sim: None,
        });
    }

    // 4. Lệch thụt đầu dòng.
    if let Some(text) = strip_leading_whitespace_match(content, search) {
        return Some(SearchMatch {
            text,
            strategy: MatchStrategy::StripWhitespace,
            sim: None,
        });
    }

    // 5. Fuzzy ≥0.95: đúng 1 ứng viên → áp (kèm cảnh báo ở applyEditBlocks);
    //    ≥2 → KHÔNG đoán, coi như miss; 0 → None.
    if let FuzzyResolution::Unique(cand) = resolve_fuzzy(content, search, DEFAULT_FUZZY_THRESHOLD) {
        return Some(SearchMatch {
            text: cand.text,
            strategy: MatchStrategy::Fuzzy,
            sim: Some(cand.sim),
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    // Nguồn file mẫu: search-replace.test.ts:27-36.
    const SOURCE: &str = "export function add(a, b) {\n  return a + b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n";

    #[test]
    fn exact_match_uses_exact_strategy() {
        // search-replace.test.ts:39-42
        let m = match_search(SOURCE, "  return a + b;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::Exact);
        assert_eq!(m.text, "  return a + b;");
        assert_eq!(m.sim, None);
    }

    #[test]
    fn indent_off_still_matches_and_keeps_file_indent() {
        // search-replace.test.ts:44-48
        let m = match_search(SOURCE, "return a + b;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::StripWhitespace);
        assert_eq!(m.text, "  return a + b;");
    }

    #[test]
    fn leading_newline_single_line_expands_to_file_line() {
        // search-replace.test.ts:50-54 — TS trả strip-whitespace (tầng 1 nới dòng chứa)
        let m = match_search(SOURCE, "\n  return a + b;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::StripWhitespace);
        assert_eq!(m.text, "  return a + b;");
    }

    #[test]
    fn blank_first_line_then_exact_matches() {
        // search-replace.test.ts:56-60
        let m = match_search(SOURCE, "\nexport function add(a, b) {\n  return a + b;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::StripBlankFirstLine);
        assert!(m.text.contains("export function add"));
    }

    #[test]
    fn ellipsis_expands_to_missing_lines() {
        // search-replace.test.ts:62-67
        let content = "line1\nline2\nline3\nline4";
        let m = match_search(content, "line1\n...\nline4").unwrap();
        assert_eq!(m.strategy, MatchStrategy::Ellipsis);
        assert_eq!(m.text, "line1\nline2\nline3\nline4");
    }

    #[test]
    fn no_match_returns_none_no_guessing() {
        // search-replace.test.ts:69-71
        assert!(match_search(SOURCE, "khong ton tai o day").is_none());
    }

    #[test]
    fn line_aligned_occurrence_preferred_over_mid_token() {
        // Ngữ nghĩa tầng 1 (search-replace.ts:173-185): có cả khớp-giữa-token
        // và khớp-trọn-dòng thì chọn trọn dòng, dù token đứng trước.
        let content = "xreturn a;\nreturn a;";
        let m = match_search(content, "return a;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::Exact);
        assert_eq!(m.text, "return a;");
    }

    #[test]
    fn only_mid_token_occurrence_expands_to_whole_line() {
        // Chỉ còn chỗ giữa token → nới ra cả dòng (search-replace.ts:185).
        let m = match_search("xreturn a;", "return a;").unwrap();
        assert_eq!(m.strategy, MatchStrategy::StripWhitespace);
        assert_eq!(m.text, "xreturn a;");
    }

    #[test]
    fn trailing_newline_is_not_expanded_past() {
        // Quy tắc search-replace.ts:146-149: mẫu kết thúc bằng '\n' (xoá cả dòng)
        // thì giữ đúng dấu xuống dòng, không nới sang dòng kế.
        let m = match_search("a\nb\nc", "b\n").unwrap();
        assert_eq!(m.text, "b\n");
        assert_eq!(m.strategy, MatchStrategy::StripWhitespace);
    }

    #[test]
    fn fuzzy_unique_hit_returns_strategy_and_sim() {
        // search-replace.fuzzy.test.ts:36-50 — lệch 1 ký tự (qty → qtx).
        let content = [
            "export function calcTotal(items: Item[]): number {",
            "  let total = 0;",
            "  for (const it of items) {",
            "    total += it.price * it.qty;",
            "  }",
            "  return total;",
            "}",
        ]
        .join("\n");
        let search = [
            "export function calcTotal(items: Item[]): number {",
            "  let total = 0;",
            "  for (const it of items) {",
            "    total += it.price * it.qtx;",
            "  }",
            "  return total;",
            "}",
        ]
        .join("\n");
        let m = match_search(&content, &search).unwrap();
        assert_eq!(m.strategy, MatchStrategy::Fuzzy);
        assert_eq!(m.text, content);
        assert!(m.sim.unwrap() >= DEFAULT_FUZZY_THRESHOLD);
    }

    #[test]
    fn fuzzy_large_difference_still_misses() {
        // search-replace.fuzzy.test.ts:52-54
        let content = [
            "export function calcTotal(items: Item[]): number {",
            "  let total = 0;",
            "  for (const it of items) {",
            "    total += it.price * it.qty;",
            "  }",
            "  return total;",
            "}",
        ]
        .join("\n");
        assert!(match_search(&content, "hoàn toàn khác bất kỳ đâu\ntrong file này cả").is_none());
    }

    #[test]
    fn fuzzy_ambiguous_two_candidates_is_none() {
        // search-replace.fuzzy.test.ts:86-108 ở tầng applyEditBlocks; ở tầng
        // matchSearch hai ứng viên ≥0.95 → không đoán → None.
        let sym = [
            "function gamma() {",
            "  doWork(alphaState);",
            "  return 1;",
            "}",
            "",
            "function gamma() {",
            "  doWork(alphaState);",
            "  return 2;",
            "}",
        ]
        .join("\n");
        let search = "function gamma() {\n  doWork(alphaState);\n  return 9;\n}";
        assert!(match_search(&sym, search).is_none());
        // Và resolve_fuzzy phải phân loại ambiguous với đúng 2 ứng viên.
        match resolve_fuzzy(&sym, search, DEFAULT_FUZZY_THRESHOLD) {
            FuzzyResolution::Ambiguous(cands) => assert_eq!(cands.len(), 2),
            other => panic!("mong đợi Ambiguous, nhận được {other:?}"),
        }
    }

    #[test]
    fn similarity_mirrors_ts_basics() {
        // search-replace.fuzzy.test.ts:12-23
        assert_eq!(similarity("const a = 1;", "const a = 1;"), 1.0);
        assert_eq!(similarity("abc", "xyz"), 0.0);
        let a = "function calcTotal(items) {\n  return items.reduce((s, i) => s + i.price, 0);\n}";
        let b = "function calcTotal(items) {\n  return items.reduce((s, i) => s + i.pricf, 0);\n}";
        assert!(similarity(a, b) >= 0.95);
    }

    #[test]
    fn ellipsis_detection_and_reversed_range_guard() {
        // hasEllipsis (search-replace.ts:81-85): trim == '...' | '…' | trimStart bắt đầu "... "
        assert!(has_ellipsis("  ..."));
        assert!(has_ellipsis("\t…"));
        assert!(has_ellipsis("... và còn nữa"));
        assert!(!has_ellipsis(".."));
        assert!(!has_ellipsis("abc"));
        // Đuôi TRƯỚC đầu → từ chối (search-replace.ts:96-98), tránh chuỗi rỗng khớp mọi nơi.
        assert_eq!(
            expand_ellipsis("line1\nline2\nline3", "line3\n...\nline1"),
            None
        );
    }

    #[test]
    fn strategy_names_match_ts_strings() {
        assert_eq!(MatchStrategy::Exact.as_str(), "exact");
        assert_eq!(MatchStrategy::StripWhitespace.as_str(), "strip-whitespace");
        assert_eq!(
            MatchStrategy::StripBlankFirstLine.as_str(),
            "strip-blank-first-line"
        );
        assert_eq!(MatchStrategy::Ellipsis.as_str(), "ellipsis");
        assert_eq!(MatchStrategy::Fuzzy.as_str(), "fuzzy");
    }
}
