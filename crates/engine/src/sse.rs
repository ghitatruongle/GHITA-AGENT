//! Rust port of the `SSEDecoder`/`SSEEncoder` wire logic in
//! `packages/ai-engine/src/providers/sse-stream.ts` (lines 98-158 / 20-26).
//!
//! Parity notes vs the JS reference (do not "fix" — the TS side matches
//! against this behaviour):
//! - Events are split on the literal `"\n\n"` only. CRLF streams
//!   (`"\r\n\r\n"`) are NOT special-cased, exactly like JS `split('\n\n')`:
//!   a CRLF-framed stream only decodes via `flush()` / when a `"\n\n"`
//!   boundary eventually appears.
//! - Each part is trimmed before parsing (JS `part.trim()`), which also
//!   strips a leading `'\r'` left over from CRLF line endings.
//! - Lines are split on `'\n'`; a trailing `'\r'` on a data line is kept
//!   verbatim (JS keeps it too — `line.slice(6)` does not trim).
//! - `event: ` consumes 7 chars and the remainder is trimmed;
//!   `data: ` consumes 6 chars and the remainder is kept UNTRIMMED.
//!   Lines without the trailing space (`event:x`, `data:x`) are ignored.
//! - Missing event type or zero data lines → part skipped.
//! - The joined data is validated with `serde_json` (parse must succeed),
//!   but the output embeds the raw joined text verbatim — never a
//!   re-serialised `Value` — so key order and float formatting survive.

/// Stateful SSE decoder core (pure Rust, no napi dependency).
#[derive(Debug, Default)]
pub struct SseDecoderCore {
    buffer: String,
}

impl SseDecoderCore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a chunk; returns one JSON string per completed event:
    /// `{"type":"<event>","data":<raw-data-json>}`.
    pub fn decode(&mut self, chunk: &str) -> Vec<String> {
        self.buffer.push_str(chunk);
        let mut events = Vec::new();
        // Equivalent to JS `buffer.split('\n\n')` + `pop()` the tail:
        // every complete part before the last delimiter is parsed now,
        // the trailing partial part stays buffered for the next call.
        while let Some(idx) = self.buffer.find("\n\n") {
            let part: String = self.buffer.drain(..idx + 2).collect();
            if let Some(event) = parse_event_part(part.trim()) {
                events.push(event);
            }
        }
        events
    }

    /// Parse whatever remains buffered as one final event.
    /// Buffer is cleared in all cases (JS: `this.buffer = ''`).
    pub fn flush(&mut self) -> Option<String> {
        if self.buffer.trim().is_empty() {
            self.buffer.clear();
            return None;
        }
        let event = parse_event_part(self.buffer.trim());
        self.buffer.clear();
        event
    }
}

/// Parse one trimmed part into `{"type":...,"data":...}` JSON text.
/// Returns `None` for: missing/empty event type, no `data: ` line, or
/// data that `serde_json` cannot parse (validation only — the raw text
/// is embedded verbatim in the output).
fn parse_event_part(raw: &str) -> Option<String> {
    let mut event_type: Option<&str> = None;
    let mut data_lines: Vec<&str> = Vec::new();

    for line in raw.split('\n') {
        if let Some(rest) = line.strip_prefix("event: ") {
            event_type = Some(rest.trim());
        } else if let Some(rest) = line.strip_prefix("data: ") {
            data_lines.push(rest);
        }
    }

    // JS: `if (!type || dataLines.length === 0) return null;`
    // Note: JS `type` is the trimmed remainder; empty string is falsy.
    let event_type = event_type.filter(|t| !t.is_empty())?;
    if data_lines.is_empty() {
        return None;
    }

    let data = data_lines.join("\n");
    // Validate only; discard the parsed value so raw formatting survives.
    serde_json::from_str::<serde_json::Value>(&data).ok()?;

    let type_json = serde_json::to_string(event_type).ok()?;
    let mut out = String::with_capacity(data.len() + type_json.len() + 16);
    out.push_str("{\"type\":");
    out.push_str(&type_json);
    out.push_str(",\"data\":");
    out.push_str(&data);
    out.push('}');
    Some(out)
}

/// Encode one event into SSE wire format: `event: <type>\ndata: <json>\n\n`.
/// `data_json` is embedded verbatim (caller supplies JSON text, mirroring
/// JS `JSON.stringify(event.data)` on the TS side).
pub fn sse_encode(event_type: &str, data_json: &str) -> String {
    let mut out = String::with_capacity(event_type.len() + data_json.len() + 14);
    out.push_str("event: ");
    out.push_str(event_type);
    out.push_str("\ndata: ");
    out.push_str(data_json);
    out.push_str("\n\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // (1) Chunk split mid-event: half of the frame stays buffered until
    // the next chunk completes it (JS: last split part kept in buffer).
    #[test]
    fn chunk_split_mid_event() {
        let mut d = SseDecoderCore::new();
        let first = d.decode("event: content_delta\ndata: {\"content\":\"hel");
        assert!(first.is_empty());
        let second = d.decode("lo\"}\n\n");
        assert_eq!(
            second,
            vec!["{\"type\":\"content_delta\",\"data\":{\"content\":\"hello\"}}".to_string()]
        );
    }

    // (2) Multiple data: lines are joined with '\n' (JS dataLines.join('\n')).
    #[test]
    fn multiple_data_lines_joined_with_newline() {
        let mut d = SseDecoderCore::new();
        // Joined data is "{\n\"a\":1\n}" — still valid JSON, kept verbatim.
        let out = d.decode("event: usage\ndata: {\ndata: \"a\":1\ndata: }\n\n");
        assert_eq!(out, vec!["{\"type\":\"usage\",\"data\":{\n\"a\":1\n}}".to_string()]);
    }

    // (3) Invalid JSON part is skipped; the valid neighbour still decodes.
    #[test]
    fn invalid_json_skipped_valid_kept() {
        let mut d = SseDecoderCore::new();
        let out = d.decode(
            "event: ping\ndata: {not json}\n\nevent: ping\ndata: {\"ts\":1}\n\n",
        );
        assert_eq!(out, vec!["{\"type\":\"ping\",\"data\":{\"ts\":1}}".to_string()]);
    }

    // (4) Part without an `event: ` line is skipped (JS: `!type` → null).
    #[test]
    fn missing_event_line_skipped() {
        let mut d = SseDecoderCore::new();
        let out = d.decode("data: {\"a\":1}\n\nevent: ping\ndata: {\"ts\":2}\n\n");
        assert_eq!(out, vec!["{\"type\":\"ping\",\"data\":{\"ts\":2}}".to_string()]);
    }

    // (5) flush() on empty buffer → None.
    #[test]
    fn flush_empty_buffer_is_none() {
        let mut d = SseDecoderCore::new();
        assert_eq!(d.flush(), None);
        // Whitespace-only buffer also flushes to None (JS: !buffer.trim()).
        let _ = d.decode("   ");
        assert_eq!(d.flush(), None);
    }

    // (6) flush() with a complete event still buffered (no trailing \n\n) → Some,
    // and a second flush finds the buffer cleared.
    #[test]
    fn flush_yields_buffered_event_then_clears() {
        let mut d = SseDecoderCore::new();
        let out = d.decode("event: message_stop\ndata: {\"finishReason\":\"stop\"}");
        assert!(out.is_empty());
        assert_eq!(
            d.flush(),
            Some("{\"type\":\"message_stop\",\"data\":{\"finishReason\":\"stop\"}}".to_string())
        );
        assert_eq!(d.flush(), None);
    }

    // (7) Encoder emits the exact wire format `event: T\ndata: D\n\n`.
    #[test]
    fn encoder_wire_format() {
        assert_eq!(
            sse_encode("ping", "{\"ts\":1}"),
            "event: ping\ndata: {\"ts\":1}\n\n"
        );
    }

    // Extra parity: data payload survives verbatim (key order + float text),
    // i.e. output is NOT a re-serialised Value.
    #[test]
    fn data_text_preserved_verbatim() {
        let mut d = SseDecoderCore::new();
        let out = d.decode("event: x\ndata: { \"b\" : 1.50 , \"a\" : 2 }\n\n");
        assert_eq!(
            out,
            vec!["{\"type\":\"x\",\"data\":{ \"b\" : 1.50 , \"a\" : 2 }}".to_string()]
        );
    }

    // Extra parity: `data:` without the space after the colon is not a
    // data line (JS startsWith('data: ')), so the part is dropped.
    #[test]
    fn data_line_without_space_ignored() {
        let mut d = SseDecoderCore::new();
        let out = d.decode("event: x\ndata:{\"a\":1}\n\n");
        assert!(out.is_empty());
    }
}
