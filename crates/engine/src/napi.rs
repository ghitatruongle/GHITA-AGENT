//! ghita-engine napi surface — JSON string in/out (cô lập upstream churn).
#![expect(dead_code)]

use napi::bindgen_prelude::*;

use napi_derive::napi;

use crate::client::CompletionRequest;
use crate::sse::SseDecoderCore;

/// Hoàn tất một lượt: parse JSON payload → ModelClient → JSON response.
/// Chọn adapter theo `provider` field. Fallback Task trait nếu napi async
/// có vấn đề — hiện dùng napi async fn (Promise) với feature "async".
#[napi]
pub async fn engine_complete(payload: String) -> Result<String> {
    let req: CompletionRequest = serde_json::from_str(&payload)
        .map_err(|e| Error::new(Status::GenericFailure, format!("bad payload: {e}")))?;
    let client = make_client(&req.provider)?;
    let resp = client
        .complete(&req)
        .await
        .map_err(|e| Error::new(Status::GenericFailure, format!("{e}")))?;
    serde_json::to_string(&resp)
        .map_err(|e| Error::new(Status::GenericFailure, format!("encode: {e}")))
}

fn make_client(provider: &str) -> Result<std::sync::Arc<dyn crate::ModelClient>> {
    #[cfg(feature = "rig")]
    {
        if let Some(c) = crate::rig_adapter::RigAdapter::for_provider(provider) {
            return Ok(std::sync::Arc::new(c) as std::sync::Arc<dyn crate::ModelClient>);
        }
        Err(Error::new(
            Status::GenericFailure,
            format!("unknown provider: {provider} (openai|anthropic)"),
        ))
    }
    #[cfg(not(feature = "rig"))]
    {
        let _ = provider;
        Err(Error::new(
            Status::GenericFailure,
            "rig feature not enabled in this build",
        ))
    }
}

/// Ping — addon availability probe cho TS bridge.
#[napi]
pub fn engine_available() -> bool {
    true
}

// --- SSE (GĐ2 phần A): Rust port của SSEDecoder/SSEEncoder ---
// Core logic thuần Rust ở crate::sse (SseDecoderCore / sse_encode);
// binding napi ở đây chỉ là lớp mỏng. JS surface sinh ra:
// `new SseDecoder()`, `decoder.decode(chunk): string[]`,
// `decoder.flush(): string | null`, `sseEncode(eventType, dataJson): string`.
//
// Lưu ý: derive 2.16 unwrap `&mut self` bằng `Box::leak(Box::from_raw(..))`
// rồi gọi trực tiếp `this.decode(...)` — tức method phải là hàm thường
// nhận `&mut self`, trả `Vec<String>` / `Option<String>` (cả hai đều có
// ToNapiValue). KHÔNG khai báo method là #[napi] riêng lẻ (async/`&mut`
// self không được hỗ trợ kiểu đó trong derive này).

/// Stateful SSE decoder — mirror `SSEDecoder` trong sse-stream.ts.
#[napi]
pub struct SseDecoder {
    core: SseDecoderCore,
}

#[napi]
impl SseDecoder {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            core: SseDecoderCore::new(),
        }
    }

    /// Nạp một chunk văn bản; trả về một chuỗi JSON
    /// `{"type":"<event>","data":<raw>}` cho mỗi event hoàn chỉnh.
    #[napi]
    pub fn decode(&mut self, chunk: String) -> Vec<String> {
        self.core.decode(&chunk)
    }

    /// Flush phần còn sót trong buffer thành event cuối (nếu hợp lệ).
    #[napi]
    pub fn flush(&mut self) -> Option<String> {
        self.core.flush()
    }
}

/// Mã hoá một event thành wire format: `event: <type>\ndata: <json>\n\n`.
#[napi]
pub fn sse_encode(event_type: String, data_json: String) -> String {
    crate::sse::sse_encode(&event_type, &data_json)
}
