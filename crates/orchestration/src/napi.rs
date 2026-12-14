//! napi bindings for the orchestration journal (feature `addon`).
//!
//! Exposes one JS class, `OrchestrationSession`, wrapping a [`Journal`]:
//! record events (as typed JSON via `recordJson`, or via the convenience
//! recorders), then fold them with a deterministic `replay()` / `digestHex()`.
//! Consumed by the sidecar drain (`drainOrchJournal` in
//! `apps/desktop/src-tauri/sidecar/server.mjs`) behind the `GHITA_ORCH=native`
//! flag (GĐ3-C / T4): journal records are mapped to the serde `type`-tagged
//! event JSON and fed in via `recordJson`; the per-run replay digest is read
//! back via `digestHex` for the e2e parity check. napi-rs exports the methods
//! as camelCase (`record_json` -> `recordJson`, `digest_hex` -> `digestHex`).

use napi_derive::napi;

use crate::{ApprovalDecision, Journal, SessionEvent};

#[napi(object)]
pub struct ReplaySummary {
    pub total_events: u32,
    pub tool_calls: u32,
    pub final_status: Option<String>,
    /// FNV-1a replay hash as 16 hex chars (u64 does not survive JS number
    /// precision past 2^53, so it crosses the boundary as a string).
    pub hash_hex: String,
}

#[napi]
pub struct OrchestrationSession {
    journal: Journal,
}

#[napi]
impl OrchestrationSession {
    #[napi(constructor)]
    pub fn new(run_id: String) -> Self {
        OrchestrationSession { journal: Journal::new(run_id) }
    }

    /// Append the event encoded as JSON (the serde `type` tag format of
    /// [`SessionEvent`]); returns the event's journal index.
    #[napi]
    pub fn record_json(&mut self, json: String) -> napi::Result<u32> {
        let event: SessionEvent = serde_json::from_str(&json).map_err(|e| {
            napi::Error::new(napi::Status::GenericFailure, format!("invalid event JSON: {e}"))
        })?;
        Ok(self.journal.record(event) as u32)
    }

    #[napi]
    pub fn record_user_message(&mut self, text: String) -> u32 {
        self.journal.record(SessionEvent::UserMessage { text }) as u32
    }

    #[napi]
    pub fn record_assistant_delta(&mut self, text: String) -> u32 {
        self.journal.record(SessionEvent::AssistantDelta { text }) as u32
    }

    #[napi]
    pub fn record_approval_decided(&mut self, approved: bool) -> u32 {
        let decision = if approved { ApprovalDecision::Approved } else { ApprovalDecision::Rejected };
        self.journal.record(SessionEvent::ApprovalDecided { decision }) as u32
    }

    #[napi]
    pub fn run_id(&self) -> String {
        self.journal.run_id().to_string()
    }

    #[napi]
    pub fn len(&self) -> u32 {
        self.journal.len() as u32
    }

    #[napi]
    pub fn is_empty(&self) -> bool {
        self.journal.is_empty()
    }

    /// Deterministic replay fold of everything recorded so far.
    #[napi]
    pub fn replay(&self) -> ReplaySummary {
        let digest = self.journal.replay();
        ReplaySummary {
            total_events: digest.total_events as u32,
            tool_calls: digest.tool_calls as u32,
            final_status: digest.final_status,
            hash_hex: format!("{:016x}", digest.hash),
        }
    }

    /// Replay hash only, as 16 hex chars.
    #[napi]
    pub fn digest_hex(&self) -> String {
        format!("{:016x}", self.journal.digest())
    }
}
