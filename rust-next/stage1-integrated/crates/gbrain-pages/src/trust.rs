//! How far a page is trusted by what its head says about where it came from. That can only lower it: the same rules as today's
//! `src/core/trust/channel.ts`, `ownerPageTrust`.

use crate::text::trim;
use gbrain_records::trust::{OWN, is_known, lower};
use serde_json::{Map, Value};

const OUTSIDE: &str = "external_untrusted";
const AGENT: &str = "agent_written";

/// A page says which program wrote it, and nothing here is taken for the owner's word: that is only in the store.
pub fn of_page(head: &Map<String, Value>) -> &str {
    let text = |k: &str| head.get(k).and_then(Value::as_str).map_or("", trim);
    let has = |k: &str| !text(k).is_empty();
    let mut is = OWN;
    // Not trimmed today either.
    if let Some(t) = head.get("trust_tier").and_then(Value::as_str)
        && is_known(t)
    {
        is = lower(is, t);
    }
    for k in ["source_kind", "ingested_via", "captured_via"] {
        is = lower(is, by_channel(text(k)));
    }
    if let Some(t) = head.get("transcript_import") {
        let harness = t.get("harness").and_then(Value::as_str).map_or("", trim);
        let own = [
            "claude-code",
            "codex",
            "openclaw",
            "cursor",
            "hermes",
            "gemini-cli",
            "opencode",
            "chatgpt",
            "claude",
            "grok",
        ];
        if own.iter().any(|h| h.eq_ignore_ascii_case(harness)) {
            is = lower(is, AGENT);
        } else if t.is_object() || t.is_array() {
            return OUTSIDE;
        }
    }
    let clipped = has("clipped_at")
        || has("clipper")
        || text("captured_via") == "clipper"
        || text("type") == "clipping";
    if has("source_url") && clipped {
        return OUTSIDE;
    }
    if text("provenance") == "auto-extracted"
        || head.get("dream_generated") == Some(&Value::Bool(true))
        || text("dream_generated") == "true"
        || text("extracted_by").starts_with("extract_atoms")
        || text("synthesized_by").starts_with("synthesize_concepts")
    {
        is = lower(is, AGENT);
    }
    is
}
fn by_channel(v: &str) -> &'static str {
    match v {
        "webhook" | "file-watcher" | "inbox-folder" | "cron-scheduler" | "ingest_capture"
        | "google" | "github" | "meetings" | "slack" | "imessage" | "apple-contacts"
        | "published-works" => OUTSIDE,
        "put_page" | "capture-cli" | "capture-mcp" | "capture" | "life-chronicle:auto" => AGENT,
        _ if v.starts_with("connector:") => OUTSIDE,
        _ if v.starts_with("mcp:") => AGENT,
        _ => OWN,
    }
}
