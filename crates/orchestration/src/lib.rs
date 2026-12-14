//! GHITA agent orchestration journal + deterministic replay (GĐ3 / T4.1 khung).
//!
//! Models the event stream of one agent run as an append-only journal and
//! folds it into a deterministic digest: replaying the same event sequence
//! always yields the same [`ReplayDigest`]. This is the DONE criterion of
//! T4.1 ("replay 20 lượt cùng digest").
//!
//! The event variants mirror what the `agent_run` handler in
//! `apps/desktop/src-tauri/sidecar/server.mjs` (socket.on('agent_run'), ~line
//! 2148) emits today:
//! - `chat_start` broadcast (server.mjs:2209)            -> SessionStarted
//! - the user task itself (server.mjs:2158, :2209)       -> UserMessage
//! - `chat_chunk` broadcasts inside the ReAct loop
//!   (server.mjs:2642, :2652)                            -> AssistantDelta
//! - `agent_tool_call` broadcast (server.mjs:2657)       -> ToolCallRequested
//! - `agent_tool_result` broadcast (server.mjs:2660)     -> ToolResultReceived
//! - `proposeEditToClient` approval gate (server.mjs:437,
//!   called at :2254)                                    -> ApprovalRequested / ApprovalDecided
//! - `agent_run_done` broadcast (server.mjs:2693)        -> SessionFinished
//! - `chat_error` emits (server.mjs:2151, :2707, :2732)  -> ErrorOccurred
//!
//! This crate is a khung (skeleton): NOT wired into the sidecar/desktop yet.
//! GĐ3 agent C will connect it behind a flag (later phases T4.2/T4.3).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[cfg(feature = "addon")]
mod napi;

/// FNV-1a 64-bit offset basis.
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
/// FNV-1a 64-bit prime.
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// Terminal status of a finished run. Mirrors the `finalStatus` values the
/// handler persists via `agentRunJournal.markStatus` (server.mjs:2716-2721):
/// 'exhausted' | 'interrupted' | 'failed', plus the success path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Completed,
    Exhausted,
    Interrupted,
    Failed,
}

impl SessionStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionStatus::Completed => "completed",
            SessionStatus::Exhausted => "exhausted",
            SessionStatus::Interrupted => "interrupted",
            SessionStatus::Failed => "failed",
        }
    }
}

/// Whether the user approved an [`SessionEvent::ApprovalRequested`] gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approved,
    Rejected,
}

/// One journaled event of an agent session. Serialized with an explicit
/// `type` tag so the journal on disk stays readable from JS.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEvent {
    /// Run created (mirrors the `chat_start` broadcast, server.mjs:2209).
    SessionStarted {
        run_id: String,
        /// True when resuming a previous run (`resumeFrom`, server.mjs:2214).
        resumed: bool,
    },
    /// The user's task for this run (server.mjs:2158).
    UserMessage { text: String },
    /// A streamed chunk of assistant text (`chat_chunk`, server.mjs:2642).
    AssistantDelta { text: String },
    /// The agent asked to run a tool (`agent_tool_call`, server.mjs:2657).
    ToolCallRequested {
        step: u64,
        tool: String,
        /// Tool input as compact JSON text (kept as a string so replay does
        /// not depend on JSON object key ordering in serde_json::Value).
        input_json: String,
    },
    /// A tool finished (`agent_tool_result`, server.mjs:2660).
    ToolResultReceived { step: u64, tool: String, output: String },
    /// A gated action awaits user approval (`proposeEditToClient`,
    /// server.mjs:437 / :2254).
    ApprovalRequested { tool: String, path: String },
    /// The user answered the approval gate.
    ApprovalDecided { decision: ApprovalDecision },
    /// Run finished (`agent_run_done`, server.mjs:2693).
    SessionFinished { status: SessionStatus, iterations: u64 },
    /// Run failed (`chat_error`, server.mjs:2151 / :2707 / :2732).
    ErrorOccurred { message: String },
}

impl SessionEvent {
    /// Stable snake_case kind name (also the serde `type` tag).
    pub fn kind(&self) -> &'static str {
        match self {
            SessionEvent::SessionStarted { .. } => "session_started",
            SessionEvent::UserMessage { .. } => "user_message",
            SessionEvent::AssistantDelta { .. } => "assistant_delta",
            SessionEvent::ToolCallRequested { .. } => "tool_call_requested",
            SessionEvent::ToolResultReceived { .. } => "tool_result_received",
            SessionEvent::ApprovalRequested { .. } => "approval_requested",
            SessionEvent::ApprovalDecided { .. } => "approval_decided",
            SessionEvent::SessionFinished { .. } => "session_finished",
            SessionEvent::ErrorOccurred { .. } => "error_occurred",
        }
    }

    /// Normalized single-line rendering fed into the replay hash. Field
    /// order is fixed here, so the digest does not depend on serde_json
    /// object key ordering or on struct field order.
    pub fn canonical_line(&self) -> String {
        match self {
            SessionEvent::SessionStarted { run_id, resumed } => {
                format!("session_started|{}|{}", run_id, u8::from(*resumed))
            }
            SessionEvent::UserMessage { text } => format!("user_message|{}", text),
            SessionEvent::AssistantDelta { text } => format!("assistant_delta|{}", text),
            SessionEvent::ToolCallRequested { step, tool, input_json } => {
                format!("tool_call_requested|{}|{}|{}", step, tool, input_json)
            }
            SessionEvent::ToolResultReceived { step, tool, output } => {
                format!("tool_result_received|{}|{}|{}", step, tool, output)
            }
            SessionEvent::ApprovalRequested { tool, path } => {
                format!("approval_requested|{}|{}", tool, path)
            }
            SessionEvent::ApprovalDecided { decision } => {
                let d = match decision {
                    ApprovalDecision::Approved => "approved",
                    ApprovalDecision::Rejected => "rejected",
                };
                format!("approval_decided|{}", d)
            }
            SessionEvent::SessionFinished { status, iterations } => {
                format!("session_finished|{}|{}", status.as_str(), iterations)
            }
            SessionEvent::ErrorOccurred { message } => format!("error_occurred|{}", message),
        }
    }
}

/// Append-only journal of one agent session's events.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Journal {
    run_id: String,
    events: Vec<SessionEvent>,
}

impl Journal {
    pub fn new(run_id: impl Into<String>) -> Self {
        Journal { run_id: run_id.into(), events: Vec::new() }
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    /// Append one event; returns its index in the journal.
    pub fn record(&mut self, event: SessionEvent) -> u64 {
        let index = self.events.len() as u64;
        self.events.push(event);
        index
    }

    pub fn events(&self) -> &[SessionEvent] {
        &self.events
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// Deterministic replay fold of this journal.
    pub fn replay(&self) -> ReplayDigest {
        replay(&self.events)
    }

    /// Replay hash only (see [`ReplayDigest::hash`]).
    pub fn digest(&self) -> u64 {
        self.replay().hash
    }
}

/// Deterministic summary of a replayed event sequence.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayDigest {
    /// Total number of events replayed.
    pub total_events: u64,
    /// Event count per kind (keyed by [`SessionEvent::kind`]).
    pub counts_by_kind: BTreeMap<String, u64>,
    /// Number of `ToolCallRequested` events.
    pub tool_calls: u64,
    /// Terminal status: the last `SessionFinished` status, or `"error"` if
    /// the last terminal event was an error; `None` if the sequence never
    /// reached a terminal event.
    pub final_status: Option<String>,
    /// FNV-1a 64-bit hash over the canonical line of every event, in order.
    /// The empty sequence hashes to the FNV offset basis.
    pub hash: u64,
}

/// Fold an event sequence into its deterministic digest. Pure: replaying
/// the same slice always yields an identical [`ReplayDigest`].
pub fn replay(events: &[SessionEvent]) -> ReplayDigest {
    let mut digest = ReplayDigest { hash: FNV_OFFSET_BASIS, ..ReplayDigest::default() };
    for event in events {
        *digest.counts_by_kind.entry(event.kind().to_string()).or_insert(0) += 1;
        match event {
            SessionEvent::ToolCallRequested { .. } => digest.tool_calls += 1,
            SessionEvent::SessionFinished { status, .. } => {
                digest.final_status = Some(status.as_str().to_string());
            }
            SessionEvent::ErrorOccurred { .. } => {
                digest.final_status = Some("error".to_string());
            }
            _ => {}
        }
        digest.hash = fnv1a_update(digest.hash, event.canonical_line().as_bytes());
        // Separator so ["ab", "c"] and ["a", "bc"] cannot collide.
        digest.hash = fnv1a_update(digest.hash, &[0xff]);
    }
    digest.total_events = events.len() as u64;
    digest
}

/// One FNV-1a 64-bit step over `bytes`, continuing from `hash`.
fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

/// FNV-1a 64-bit hash of `bytes` from the offset basis.
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    fnv1a_update(FNV_OFFSET_BASIS, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fixed 20-event sample session (T4.1 fixture).
    fn sample_events() -> Vec<SessionEvent> {
        vec![
            SessionEvent::SessionStarted { run_id: "run_test_1".to_string(), resumed: false },
            SessionEvent::UserMessage { text: "fix the flaky test".to_string() },
            SessionEvent::AssistantDelta { text: "Let me look at the test.".to_string() },
            SessionEvent::ToolCallRequested {
                step: 0,
                tool: "read_file".to_string(),
                input_json: "{\"path\":\"tests/x.rs\"}".to_string(),
            },
            SessionEvent::ToolResultReceived {
                step: 0,
                tool: "read_file".to_string(),
                output: "fn it_works() {}".to_string(),
            },
            SessionEvent::ApprovalRequested {
                tool: "write_file".to_string(),
                path: "src/lib.rs".to_string(),
            },
            SessionEvent::ApprovalDecided { decision: ApprovalDecision::Approved },
            SessionEvent::ToolCallRequested {
                step: 1,
                tool: "write_file".to_string(),
                input_json: "{\"path\":\"src/lib.rs\"}".to_string(),
            },
            SessionEvent::ToolResultReceived {
                step: 1,
                tool: "write_file".to_string(),
                output: "written".to_string(),
            },
            SessionEvent::AssistantDelta { text: "Edit applied.".to_string() },
            SessionEvent::ToolCallRequested {
                step: 2,
                tool: "run_command".to_string(),
                input_json: "{\"cmd\":\"cargo test\"}".to_string(),
            },
            SessionEvent::ToolResultReceived {
                step: 2,
                tool: "run_command".to_string(),
                output: "ok. 3 passed".to_string(),
            },
            SessionEvent::AssistantDelta { text: "Tests pass.".to_string() },
            SessionEvent::ToolCallRequested {
                step: 3,
                tool: "read_file".to_string(),
                input_json: "{\"path\":\"src/lib.rs\"}".to_string(),
            },
            SessionEvent::ToolResultReceived {
                step: 3,
                tool: "read_file".to_string(),
                output: "fn it_works() { assert!(true); }".to_string(),
            },
            SessionEvent::AssistantDelta { text: "All done.".to_string() },
            SessionEvent::ToolCallRequested {
                step: 4,
                tool: "run_command".to_string(),
                input_json: "{\"cmd\":\"cargo test\"}".to_string(),
            },
            SessionEvent::ToolResultReceived {
                step: 4,
                tool: "run_command".to_string(),
                output: "ok. 3 passed".to_string(),
            },
            SessionEvent::AssistantDelta { text: "Verified.".to_string() },
            SessionEvent::SessionFinished { status: SessionStatus::Completed, iterations: 5 },
        ]
    }

    #[test]
    fn replay_is_deterministic_over_20_events() {
        let events = sample_events();
        assert_eq!(events.len(), 20);
        let first = replay(&events);
        let second = replay(&events);
        assert_eq!(first, second);
        assert_eq!(first.hash, second.hash);
        assert_eq!(first.total_events, 20);
        assert_eq!(first.tool_calls, 5);
        assert_eq!(first.final_status.as_deref(), Some("completed"));
        assert_eq!(first.counts_by_kind.get("session_started"), Some(&1));
        assert_eq!(first.counts_by_kind.get("tool_call_requested"), Some(&5));
        assert_eq!(first.counts_by_kind.get("session_finished"), Some(&1));
    }

    #[test]
    fn empty_journal_replays_to_empty_digest() {
        let digest = replay(&[]);
        assert_eq!(digest.total_events, 0);
        assert_eq!(digest.tool_calls, 0);
        assert_eq!(digest.final_status, None);
        assert!(digest.counts_by_kind.is_empty());
        assert_eq!(digest.hash, FNV_OFFSET_BASIS);
        assert_eq!(digest.hash, fnv1a64(&[]));
    }

    #[test]
    fn appending_an_event_changes_the_digest() {
        let mut events = sample_events();
        let before = replay(&events);
        events.push(SessionEvent::AssistantDelta { text: "one more".to_string() });
        let after = replay(&events);
        assert_ne!(before.hash, after.hash);
        assert_eq!(after.total_events, before.total_events + 1);
    }

    #[test]
    fn journal_records_and_replays_in_order() {
        let mut journal = Journal::new("run_test_1");
        assert!(journal.is_empty());
        for (index, event) in sample_events().into_iter().enumerate() {
            assert_eq!(journal.record(event), index as u64);
        }
        assert_eq!(journal.len(), 20);
        assert_eq!(journal.run_id(), "run_test_1");
        assert_eq!(journal.events().len(), 20);
        assert_eq!(journal.replay(), replay(journal.events()));
        assert_eq!(journal.digest(), journal.replay().hash);
    }

    #[test]
    fn events_round_trip_through_json_with_type_tag() {
        let event = SessionEvent::ToolCallRequested {
            step: 2,
            tool: "run_command".to_string(),
            input_json: "{}".to_string(),
        };
        let json = serde_json::to_string(&event).expect("serialize event");
        assert!(json.contains("\"type\":\"tool_call_requested\""), "json: {json}");
        let back: SessionEvent = serde_json::from_str(&json).expect("deserialize event");
        assert_eq!(back, event);

        let finished = SessionEvent::SessionFinished {
            status: SessionStatus::Exhausted,
            iterations: 50,
        };
        let json = serde_json::to_string(&finished).expect("serialize finished");
        assert!(json.contains("\"exhausted\""), "json: {json}");
    }

    #[test]
    fn fnv1a64_known_vectors() {
        // Empty input is the offset basis by construction.
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        // FNV-1a 64 of "a" (published test vector).
        assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    }
}
