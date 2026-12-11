// Shared TS definition of one agent-session journal event (GĐ4 phần C).
//
// This is the TypeScript mirror of the Rust `SessionEvent` enum in
// `crates/orchestration/src/lib.rs` (serde tag `type`, snake_case variant
// names, fields in snake_case on the wire). It is a definition-only
// concentration point: nothing imports it yet, and the sidecar is NOT wired
// to it in this phase (wiring is a later phase, behind GHITA_ORCH=native).
//
// Field naming follows the Rust serde wire format. The sidecar journal
// (`orchJournal` in server.mjs) currently uses camelCase JS fields
// (runId, task, input/result, accepted, ...) — mapping those onto these
// types is the later wiring phase's job, not this file's.

/** Terminal status of a finished run. Mirrors Rust `SessionStatus`. */
export type SessionStatus = 'completed' | 'exhausted' | 'interrupted' | 'failed';

/** Whether the user approved an `approval_requested` gate. Mirrors Rust `ApprovalDecision`. */
export type ApprovalDecision = 'approved' | 'rejected';

/** Snake_case kind names; also the serde `type` tag on the wire. */
export const SESSION_EVENT_KINDS = [
  'session_started',
  'user_message',
  'assistant_delta',
  'tool_call_requested',
  'tool_result_received',
  'approval_requested',
  'approval_decided',
  'session_finished',
  'error_occurred',
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

/** One journaled event of an agent session. Mirrors Rust `SessionEvent` 1-1. */
export type SessionEvent =
  | { type: 'session_started'; run_id: string; resumed: boolean }
  | { type: 'user_message'; text: string }
  | { type: 'assistant_delta'; text: string }
  | {
      type: 'tool_call_requested';
      step: number;
      tool: string;
      /** Tool input as compact JSON text (string, as in Rust, so replay does not depend on key order). */
      input_json: string;
    }
  | { type: 'tool_result_received'; step: number; tool: string; output: string }
  | { type: 'approval_requested'; tool: string; path: string }
  | { type: 'approval_decided'; decision: ApprovalDecision }
  | { type: 'session_finished'; status: SessionStatus; iterations: number }
  | { type: 'error_occurred'; message: string };

/** Type guard: is `value` a known session-event kind tag? */
export function isSessionEventKind(value: unknown): value is SessionEventKind {
  return (
    typeof value === 'string' &&
    (SESSION_EVENT_KINDS as readonly string[]).includes(value)
  );
}

/** Type guard: narrow an unknown value to a `SessionEvent` by its `type` tag. */
export function isSessionEvent(value: unknown): value is SessionEvent {
  if (typeof value !== 'object' || value === null) return false;
  return isSessionEventKind((value as { type?: unknown }).type);
}

/** The stable snake_case kind name of an event (its `type` tag). */
export function sessionEventKind(event: SessionEvent): SessionEventKind {
  return event.type;
}
