#![expect(dead_code)]

use napi_derive::napi;

#[napi(object)]
pub struct PatchSummary {
    pub applied: Vec<String>,
    pub skipped: Vec<String>,
    pub partial: bool,
}

#[napi]
pub fn apply_patch(patch_text: String, cwd: String) -> napi::Result<PatchSummary> {
    crate::apply(&patch_text, std::path::Path::new(&cwd))
        .map(|r| PatchSummary {
            applied: r.applied,
            skipped: r.skipped,
            partial: r.partial,
        })
        .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("{e}")))
}

#[napi]
pub fn patch_available() -> bool {
    true
}

/// Kết quả matchSearch cho JS — `sim` vắng mặt khi tầng không phải fuzzy
/// (đúng như `SearchMatch.sim?` ở phía TS).
#[napi(object)]
pub struct SearchMatchResult {
    pub text: String,
    pub strategy: String,
    pub sim: Option<f64>,
}

/// Port `matchSearch` (search-replace.ts:168): tìm mẫu trong nội dung, thử dần
/// exact → ellipsis → strip-blank-first-line → strip-whitespace → fuzzy ≥0.95.
/// Không khớp → `null` (napi trả `undefined` cho `Option::None`).
#[napi]
pub fn match_search(content: String, search: String) -> Option<SearchMatchResult> {
    crate::search_replace::match_search(&content, &search).map(|m| SearchMatchResult {
        text: m.text,
        strategy: m.strategy.as_str().to_string(),
        sim: m.sim,
    })
}
