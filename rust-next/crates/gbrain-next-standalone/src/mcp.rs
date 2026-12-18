//! Keyless MCP JSON-RPC 2.0 stdio server (`gbrain-next serve`) and `.gbrain-owner.sock` UDS forwarding.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use gbrain_next::{
    Brain, CompactionMode, DeleteMode, Error, OpenOptions, PutPageRequest, ScopedBrain,
    TrustBoundary,
};
use gbrain_next_domain::{
    CallerAccess, EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageSlug, RequestId, SafeText,
    SourceNamespace, TimestampUs,
};
use gbrain_next_index::SearchRequest;
use gbrain_next_storage::DurabilityMode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::stdio_rpc::{MAX_STDIO_LINE_BYTES, MCP_PROTOCOL_VERSION as MCP_SPEC_VERSION};

/// Single-owner UDS socket filename.
pub const OWNER_SOCK_FILE: &str = ".gbrain-owner.sock";
/// Pinned MCP contract protocol version.
pub const MCP_PROTOCOL_VERSION: u32 = 1;
const MAX_UDS_REQ_BYTES: usize = MAX_STDIO_LINE_BYTES + 4096;
const MAX_UDS_RESP_BYTES: usize = 64 * 1024 * 1024;
const MAX_UDS_WORKERS: usize = 32;
const MAX_LIST_LIMIT: usize = 10_000;

fn default_full_sync() -> String {
    "full_sync".into()
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct UdsForwardRequest {
    binary_version: String,
    ceiling: String,
    #[serde(default = "default_full_sync")]
    durability: String,
    rpc: Value,
}

macro_rules! mcp_tools {
    ($($n:literal => $d:literal [$($r:literal),*];)*) => {
        vec![$(json!({ "name": $n, "description": $d, "inputSchema": { "type": "object", "required": [$($r),*] } })),*]
    };
}

/// Returns the deterministic pinned `tools/list` catalog aligned with `MEMORY_VERBS v1` + `CORE_OPS`.
pub fn pinned_mcp_tools() -> Vec<Value> {
    mcp_tools! {
        "add_link" => "Add a typed outbound link edge." ["from_slug", "to_slug", "kind"];
        "delete_page" => "Soft-delete a visible page (purge is CLI-only)." ["slug"];
        "edit_page" => "Edit a visible page body via unique replace or overwrite." ["slug", "new_text"];
        "entity" => "MEMORY_VERBS v1: read entity page (default source 'people'), links, backlinks, aliases." ["slug"];
        "find_pages" => "Find visible pages by name, prefix, substring, or glob." ["pattern"];
        "forget" => "MEMORY_VERBS v1: withdraw a matching active fact from an entity (optional 'source', default 'people')." ["entity_slug", "claim"];
        "get_backlinks" => "List visible inbound backlinks to a page." ["slug"];
        "get_links" => "List visible outbound links from a page." ["slug"];
        "get_page" => "Read a visible page or bounded slice (#line=A-B or section_id)." ["slug"];
        "get_page_versions" => "Page revision metadata (history diff unavailable in keyless M2a)." ["slug"];
        "get_timeline" => "List visible pages newest-first with deterministic W32 byte ties." [];
        "get_write_request" => "Inspect durable idempotency receipt for a request_id." ["request_id"];
        "list_pages" => "List visible pages with optional source/type filters." [];
        "put_page" => "Upsert a visible page with Markdown body and wiki-link extraction." ["slug", "title", "body"];
        "query" => "Query the brain with keyless BM25 lexical ranking." ["query"];
        "recall" => "MEMORY_VERBS v1: recall relevant visible chunks via keyless BM25." ["query"];
        "remember" => "MEMORY_VERBS v1: save a provenance-tagged fact on an entity (optional 'source', default 'people')." ["entity_slug", "fact"];
        "remove_link" => "Remove a typed outbound link edge." ["from_slug", "to_slug", "kind"];
        "resolve_alias" => "Resolve Unicode-normalized alias with W186 collision flags." ["alias"];
        "search" => "Search visible pages using keyless BM25 lexical scoring." ["query"];
    }
}

fn serve_open_opts(
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
) -> OpenOptions {
    let mut opts = OpenOptions::default()
        .with_durability(dur)
        .with_compaction_mode(mode);
    if let Some(ms) = deadline_ms {
        opts = opts.with_inline_compact_deadline_ms(Some(ms));
    }
    opts
}

/// Runs `gbrain-next serve` over `stdin`/`stdout`, defaulting to `CompactionMode::Background`.
pub fn run_serve<R: BufRead, W: Write>(
    dir: &Path,
    dur: DurabilityMode,
    r: R,
    w: W,
) -> Result<(), Error> {
    run_serve_with_options(dir, dur, CompactionMode::Background, None, r, w)
}

/// Runs `gbrain-next serve` with explicit compaction mode and optional inline deadline.
pub fn run_serve_with_options<R: BufRead, W: Write>(
    dir: &Path,
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
    mut r: R,
    mut w: W,
) -> Result<(), Error> {
    match Brain::open(dir, serve_open_opts(dur, mode, deadline_ms)) {
        Ok(brain) => serve_as_owner(brain, &mut r, &mut w),
        #[cfg(unix)]
        Err(err) if err.code() == "rust_store_locked" => {
            serve_as_uds_client(dir, dur, mode, deadline_ms, &mut r, &mut w)
        }
        Err(err) => Err(err),
    }
}

fn serve_as_owner<R: BufRead, W: Write>(
    brain: Brain,
    reader: &mut R,
    writer: &mut W,
) -> Result<(), Error> {
    let brain = Arc::new(brain);
    let res = {
        #[cfg(unix)]
        let _uds = spawn_uds_listener(Arc::clone(&brain), Arc::new(AtomicBool::new(false)))?;
        feed_lines_recover(reader, MAX_STDIO_LINE_BYTES, writer, |line, w| {
            let resp = serde_json::from_str::<Value>(line).map_or_else(
                |e| Some(rpc_err(&Value::Null, -32700, &format!("parse error: {e}"))),
                |r| handle_mcp_request(&brain, CallerAccess::fail_closed_remote(), &r),
            );
            if let Some(v) = resp {
                write_json(w, &v)?;
            }
            Ok(true)
        })
    };
    if let Ok(b) = Arc::try_unwrap(brain) {
        let _ = b.close();
    }
    res
}

fn mcp_res(id: &Value, err: bool, p: &Value) -> Value {
    let txt = serde_json::to_string(p).unwrap_or_default();
    let mut content = vec![json!({ "type": "text", "text": txt })];
    let mut result = json!({ "isError": err, "content": content, "structuredContent": p });
    if !err
        && let Some(deg) = p.get("degraded").and_then(Value::as_str)
    {
        if let Some(notice) = p.get("degraded_notice").and_then(Value::as_str) {
            content.push(json!({ "type": "text", "text": notice }));
            result["content"] = Value::Array(content);
        }
        result["_meta"] = json!({ "degraded": deg });
    }
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}
fn mcp_err(id: &Value, err: &Error) -> Value {
    mcp_res(
        id,
        true,
        &serde_json::to_value(err.to_envelope(true)).unwrap_or(Value::Null),
    )
}
fn rpc_err(id: &Value, code: i32, msg: &str) -> Value {
    let clean: String =
        gbrain_next_domain::inert_text(&gbrain_next_domain::redact_secrets_and_urls(msg))
            .chars()
            .take(256)
            .collect();
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": clean } })
}

fn check_write_args(a: &Value, allowed: &[&str], tool_name: &str) -> Result<(), Error> {
    let Some(obj) = a.as_object() else {
        return Ok(());
    };
    let mut first_unknown: Option<&str> = None;
    for (k, v) in obj {
        if v.is_null() || allowed.contains(&k.as_str()) {
            continue;
        }
        let kl = k.to_ascii_lowercase();
        if matches!(
            kl.as_str(),
            "policy_key"
                | "policy"
                | "mark_private"
                | "private"
                | "is_private"
                | "owner_only"
                | "visibility"
                | "share"
                | "shared"
                | "readable_by"
                | "readable-by"
                | "readableby"
                | "readable by"
                | "readers"
                | "page_readers"
                | "member_owner_id"
                | "ignore_body_frontmatter"
                | "nobody"
                | "folder_rule_ids"
                | "is_safe_chunk"
                | "is_derived"
                | "derived_from"
                | "pinned_question"
                | "access"
                | "privacy"
                | "confidentiality"
        ) || kl.starts_with("derived_")
            || kl.starts_with("readable")
        {
            return Err(Error::permission_denied(format!(
                "remote callers cannot set ACL or privacy fields via MCP {tool_name}"
            )));
        }
        first_unknown.get_or_insert(k.as_str());
    }
    if let Some(k) = first_unknown {
        return Err(Error::invalid_argument(
            k,
            format!("unsupported {tool_name} argument"),
        ));
    }
    Ok(())
}

/// Dispatches a single MCP JSON-RPC 2.0 request strictly through a fail-closed `RemoteHandle`.
pub fn handle_mcp_request(brain: &Brain, caller: CallerAccess, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let m = req.get("method").and_then(Value::as_str).unwrap_or("");
    if m == "notifications/initialized" || (m.starts_with("notifications/") && id.is_none()) {
        return None;
    }
    let id_v = id.unwrap_or(Value::Null);
    let out = match m {
        "initialize" => {
            json!({ "jsonrpc": "2.0", "id": id_v, "result": { "protocolVersion": MCP_SPEC_VERSION, "protocol_version": MCP_PROTOCOL_VERSION, "capabilities": { "tools": {} }, "serverInfo": { "name": "gbrain-next", "version": env!("CARGO_PKG_VERSION"), "build_sha": crate::BUILD_GIT_SHA, "engine": "redb_keyless", "ceiling": "remote", "schema_fingerprint_fnv1a": EXPECTED_SCHEMA_FINGERPRINT_FNV1A } } })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id_v, "result": {} }),
        "tools/list" => {
            json!({ "jsonrpc": "2.0", "id": id_v, "result": { "tools": pinned_mcp_tools() } })
        }
        "tools/call" => {
            let p = req.get("params").unwrap_or(&Value::Null);
            let Some(name) = p.get("name").and_then(Value::as_str) else {
                return Some(mcp_err(
                    &id_v,
                    &Error::invalid_argument("name", "missing tool name"),
                ));
            };
            let args = p.get("arguments").unwrap_or(&Value::Null);
            if !args.is_null() && !args.is_object() {
                return Some(mcp_err(
                    &id_v,
                    &Error::invalid_argument("arguments", "expected JSON object"),
                ));
            }
            if args.get("caller_access").is_some_and(|v| !v.is_null()) {
                return Some(mcp_err(
                    &id_v,
                    &Error::permission_denied("remote MCP cannot supply caller_access"),
                ));
            }
            match opt_s(args, "ceiling") {
                Ok(Some(c)) if c != "remote" => {
                    return Some(mcp_err(
                        &id_v,
                        &Error::permission_denied("remote MCP cannot widen ceiling"),
                    ));
                }
                Err(e) => return Some(mcp_err(&id_v, &e)),
                Ok(_) => {}
            }
            match dispatch_scoped(&brain.remote(caller), name, args) {
                Ok(v) => mcp_res(&id_v, false, &v),
                Err(e) => mcp_err(&id_v, &e),
            }
        }
        _ => rpc_err(&id_v, -32601, &format!("method not found: {m}")),
    };
    Some(out)
}

fn opt_s<'a>(v: &'a Value, k: &str) -> Result<Option<&'a str>, Error> {
    match v.get(k).filter(|x| !x.is_null()) {
        None => Ok(None),
        Some(x) => x
            .as_str()
            .map(Some)
            .ok_or_else(|| Error::invalid_argument(k, "expected string")),
    }
}
fn req_s<'a>(v: &'a Value, k: &str) -> Result<&'a str, Error> {
    opt_s(v, k)?.ok_or_else(|| Error::invalid_argument(k, "missing required string"))
}
fn opt_bool(a: &Value, k: &str) -> Result<bool, Error> {
    match a.get(k).filter(|v| !v.is_null()) {
        None => Ok(false),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| Error::invalid_argument(k, "expected boolean")),
    }
}
fn opt_str_vec(a: &Value, k: &str) -> Result<Vec<String>, Error> {
    match a.get(k).filter(|v| !v.is_null()) {
        None => Ok(Vec::new()),
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| Error::invalid_argument(k, "expected array of strings"))
            })
            .collect(),
        Some(_) => Err(Error::invalid_argument(k, "expected array of strings")),
    }
}
fn to_v<T: Serialize>(r: T) -> Result<Value, Error> {
    serde_json::to_value(r).map_err(|e| Error::io("json", e.to_string()))
}
fn opt_u64(a: &Value, k: &str) -> Result<Option<u64>, Error> {
    match a.get(k).filter(|v| !v.is_null()) {
        None => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| Error::invalid_argument(k, "invalid integer")),
    }
}

/// Shared scoped operation dispatcher reused by both CLI (`LocalHandle`) and MCP (`RemoteHandle`).
pub fn dispatch_scoped<T: TrustBoundary>(
    h: &ScopedBrain<T>,
    name: &str,
    a: &Value,
) -> Result<Value, Error> {
    let ns = |d| -> Result<SourceNamespace, Error> {
        Ok(SourceNamespace::new(opt_s(a, "source")?.unwrap_or(d))?)
    };
    let opt_ns = || -> Result<Option<SourceNamespace>, Error> {
        Ok(opt_s(a, "source")?.map(SourceNamespace::new).transpose()?)
    };
    let rid = || -> Result<Option<RequestId>, Error> {
        Ok(opt_s(a, "request_id")?.map(RequestId::new).transpose()?)
    };
    let sl = |k| -> Result<PageSlug, Error> { Ok(PageSlug::new(req_s(a, k)?)?) };
    let fl = |k| opt_bool(a, k);
    let lim = |d| -> Result<usize, Error> {
        Ok((opt_u64(a, "limit")?.unwrap_or(d) as usize).clamp(1, MAX_LIST_LIMIT))
    };
    let pt = || -> Result<Option<String>, Error> { Ok(opt_s(a, "page_type")?.map(str::to_owned)) };
    match name {
        "put_page" => {
            check_write_args(
                a,
                &[
                    "source",
                    "slug",
                    "title",
                    "body",
                    "page_type",
                    "aliases",
                    "request_id",
                    "ceiling",
                ],
                "put_page",
            )?;
            let mut r = PutPageRequest::new(
                ns("notes")?,
                sl("slug")?,
                req_s(a, "title")?,
                req_s(a, "body")?,
            );
            if let Some(p) = opt_s(a, "page_type")? {
                p.clone_into(&mut r.page_type);
            }
            r.aliases = opt_str_vec(a, "aliases")?;
            r.request_id = rid()?;
            to_v(h.put_page(r)?)
        }
        "edit_page" => {
            check_write_args(
                a,
                &[
                    "source",
                    "slug",
                    "old_text",
                    "new_text",
                    "request_id",
                    "ceiling",
                ],
                "edit_page",
            )?;
            to_v(h.edit_page(
                &ns("notes")?,
                &sl("slug")?,
                opt_s(a, "old_text")?,
                req_s(a, "new_text")?,
                rid()?,
            )?)
        }
        "delete_page" => {
            check_write_args(
                a,
                &[
                    "source",
                    "slug",
                    "purge",
                    "confirm_purge",
                    "request_id",
                    "ceiling",
                ],
                "delete_page",
            )?;
            let m = if fl("purge")? {
                DeleteMode::Purge {
                    confirm_purge: fl("confirm_purge")?,
                }
            } else {
                DeleteMode::Soft
            };
            to_v(h.delete_page(&ns("notes")?, &sl("slug")?, m, rid()?)?)
        }
        "get_page" => {
            let (spec, s) = (req_s(a, "slug")?, ns("notes")?);
            let sid = opt_u64(a, "section_id")?
                .map(|n| {
                    u16::try_from(n)
                        .map_err(|_| Error::invalid_argument("section_id", "must be 0..=65535"))
                })
                .transpose()?;
            let lr = match (opt_u64(a, "line_from")?, opt_u64(a, "line_to")?) {
                (None, None) => None,
                (Some(lo), Some(hi)) => Some((lo as usize, hi as usize)),
                _ => {
                    return Err(Error::invalid_argument(
                        "line_range",
                        "specify both line_from and line_to",
                    ));
                }
            };
            if spec.contains('#') || sid.is_some() || lr.is_some() {
                to_v(h.get_page_slice(&s, spec, lr, sid)?)
            } else {
                to_v(h.get_page(&s, &PageSlug::new(spec)?)?)
            }
        }
        "search" | "query" | "recall" => {
            let match_mode = opt_s(a, "match")?;
            if match_mode == Some("vector") || fl("vector_only")? {
                return Err(Error::capability_unsupported(
                    "dense_vectors_m2b",
                    "Dense vector search ships in M2b.",
                ));
            }
            let mut q = SearchRequest::new(req_s(a, "query")?, lim(10)?.clamp(1, 200));
            q.source_filter = opt_ns()?;
            q.type_filter = pt()?.map(SafeText::new).transpose()?;
            let resp = h.search(&q)?;
            if match_mode == Some("hybrid") {
                Ok(json!({
                    "search_mode": "bm25_lexical_keyless",
                    "degraded": "keyless_hybrid_bm25_fallback",
                    "degraded_notice": "[gbrain degraded: keyless_hybrid_bm25_fallback] keyless mode active; serving BM25 lexical search",
                    "response": resp
                }))
            } else {
                Ok(json!({ "search_mode": "bm25_lexical_keyless", "response": resp }))
            }
        }
        "list_pages" => to_v(h.list_pages(
            opt_ns()?.as_ref(),
            pt()?.as_deref(),
            fl("include_deleted")?,
            lim(50)?,
        )?),
        "find_pages" => to_v(h.find_pages(
            req_s(a, "pattern")?,
            opt_ns()?.as_ref(),
            pt()?.as_deref(),
            lim(50)?,
        )?),
        "entity" => {
            let (src, slug) = (ns("people")?, sl("slug")?);
            Ok(
                json!({ "memory_verbs_version": 1, "entity": h.get_page(&src, &slug)?, "backlinks": h.backlinks_to(&src, &slug)? }),
            )
        }
        "get_links" => to_v(h.links_from(&ns("notes")?, &sl("slug")?)?),
        "get_backlinks" => to_v(h.backlinks_to(&ns("notes")?, &sl("slug")?)?),
        "add_link" | "remove_link" => {
            check_write_args(
                a,
                &[
                    "source",
                    "from_slug",
                    "to_source",
                    "to_slug",
                    "kind",
                    "request_id",
                    "ceiling",
                ],
                name,
            )?;
            let to_src = opt_s(a, "to_source")?
                .map(SourceNamespace::new)
                .transpose()?;
            let (fs, fsl, tsl, k, r) = (
                ns("notes")?,
                sl("from_slug")?,
                sl("to_slug")?,
                req_s(a, "kind")?,
                rid()?,
            );
            let res = if name == "add_link" {
                h.add_link(&fs, &fsl, to_src.as_ref(), &tsl, k, r)?
            } else {
                h.remove_link(&fs, &fsl, to_src.as_ref(), &tsl, k, r)?
            };
            to_v(res)
        }
        "get_timeline" => {
            let since = a
                .get("since")
                .filter(|v| !v.is_null())
                .map(|v| {
                    v.as_i64()
                        .ok_or_else(|| Error::invalid_argument("since", "invalid timestamp_us"))
                        .and_then(|n| Ok(TimestampUs::new(n)?))
                })
                .transpose()?;
            to_v(h.timeline(opt_ns()?.as_ref(), since, lim(50)?)?)
        }
        "resolve_alias" => to_v(h.resolve_alias(req_s(a, "alias")?)?),
        "remember" => {
            check_write_args(
                a,
                &[
                    "source",
                    "entity_slug",
                    "fact",
                    "kind",
                    "content_origin",
                    "provenance",
                    "request_id",
                    "ceiling",
                ],
                "remember",
            )?;
            to_v(h.remember(
                (&ns("people")?, &sl("entity_slug")?),
                req_s(a, "fact")?,
                opt_s(a, "kind")?.unwrap_or("fact"),
                opt_s(a, "content_origin")?.unwrap_or("user_said"),
                opt_s(a, "provenance")?.unwrap_or("mcp"),
                rid()?,
            )?)
        }
        "forget" => {
            check_write_args(
                a,
                &[
                    "source",
                    "entity_slug",
                    "claim",
                    "reason",
                    "request_id",
                    "ceiling",
                ],
                "forget",
            )?;
            to_v(h.forget(
                &ns("people")?,
                &sl("entity_slug")?,
                req_s(a, "claim")?,
                opt_s(a, "reason")?.unwrap_or("user_requested"),
                rid()?,
            )?)
        }
        "get_write_request" => to_v(h.write_request(req_s(a, "request_id")?)?),
        "get_page_versions" => Err(Error::capability_unsupported(
            "history_diff_unavailable",
            "Keyless M2a preserves current revision only.",
        )),
        "synthesize" | "context_pack" | "delta" | "find_conflicts" | "get_stats" => {
            Err(Error::capability_unsupported(
                "verb_not_in_keyless_m2a",
                &format!("Tool '{name}' unavailable in keyless M2a."),
            ))
        }
        "predicate_assertions" | "exhaustive_set_query" => Err(Error::capability_unsupported(
            "gst7000_assertions_m2a4",
            "Persistent GST-7000 tables ship in M2a-4.",
        )),
        other => Err(Error::unknown_tool(other)),
    }
}

enum LineRead {
    Eof,
    #[cfg(unix)]
    ShutdownBeforeRequest,
    Line(String),
    TooLarge,
    InvalidUtf8,
}

fn read_line_capped<R: BufRead>(r: &mut R, max_bytes: usize) -> Result<LineRead, Error> {
    let (mut raw, mut over) = (Vec::new(), false);
    loop {
        let buf = match r.fill_buf() {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        if buf.is_empty() {
            break;
        }
        let (take, done) = buf
            .iter()
            .position(|&b| b == b'\n')
            .map_or((buf.len(), false), |p| (p + 1, true));
        if !over && raw.len().saturating_add(take) <= max_bytes {
            raw.extend_from_slice(&buf[..take]);
        } else {
            over = true;
        }
        r.consume(take);
        if done {
            break;
        }
    }
    if over {
        return Ok(LineRead::TooLarge);
    }
    if raw.is_empty() {
        return Ok(LineRead::Eof);
    }
    Ok(String::from_utf8(raw).map_or(LineRead::InvalidUtf8, LineRead::Line))
}

fn feed_lines_recover<R: BufRead, W: Write>(
    r: &mut R,
    cap: usize,
    w: &mut W,
    mut f: impl FnMut(&str, &mut W) -> Result<bool, Error>,
) -> Result<(), Error> {
    loop {
        match read_line_capped(r, cap)? {
            LineRead::Eof => break,
            #[cfg(unix)]
            LineRead::ShutdownBeforeRequest => break,
            LineRead::TooLarge => write_json(
                w,
                &rpc_err(&Value::Null, -32600, "JSON-RPC frame exceeds size limit"),
            )?,
            LineRead::InvalidUtf8 => write_json(
                w,
                &rpc_err(&Value::Null, -32700, "invalid UTF-8 JSON-RPC frame"),
            )?,
            LineRead::Line(s) if !s.trim().is_empty() && !f(s.trim(), w)? => break,
            LineRead::Line(_) => {}
        }
    }
    Ok(())
}

fn write_json<W: Write>(w: &mut W, val: &Value) -> Result<(), Error> {
    writeln!(w, "{}", serde_json::to_string(val).unwrap_or_default())?;
    Ok(w.flush()?)
}

#[cfg(unix)]
struct WorkerSlotGuard {
    active: Arc<AtomicUsize>,
}
#[cfg(unix)]
impl Drop for WorkerSlotGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}
#[cfg(unix)]
fn unlink_if_owned(path: &Path, sock_id: (u64, u64)) {
    use std::os::unix::fs::MetadataExt as _;
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && (meta.dev(), meta.ino()) == sock_id
    {
        let _ = std::fs::remove_file(path);
    }
}
#[cfg(unix)]
struct UdsOwnerGuard {
    path: std::path::PathBuf,
    sock_id: (u64, u64),
    shutdown: Arc<AtomicBool>,
    workers: Arc<Mutex<Vec<JoinHandle<()>>>>,
    handle: Option<JoinHandle<()>>,
}
#[cfg(unix)]
impl Drop for UdsOwnerGuard {
    fn drop(&mut self) {
        // Unlink .gbrain-owner.sock only if it still refers to our (dev, ino), never a successor owner's socket.
        unlink_if_owned(&self.path, self.sock_id);
        self.shutdown.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        let handles: Vec<JoinHandle<()>> = {
            let mut g = self
                .workers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::take(&mut *g)
        };
        for h in handles {
            let _ = h.join();
        }
    }
}
#[cfg(unix)]
fn read_uds_line_shutdown<R: BufRead>(
    r: &mut R,
    max_bytes: usize,
    shutdown: &AtomicBool,
    idle_limit: Duration,
) -> Result<LineRead, Error> {
    let mut raw = Vec::new();
    let mut idle_start = std::time::Instant::now();
    let mut frame_start: Option<std::time::Instant> = None;
    let mut shutdown_seen_at: Option<std::time::Instant> = None;
    loop {
        if frame_start.is_some_and(|s| s.elapsed() >= idle_limit) {
            return Ok(LineRead::Eof);
        }
        if shutdown.load(Ordering::Acquire) {
            let started = *shutdown_seen_at.get_or_insert_with(std::time::Instant::now);
            if started.elapsed() >= Duration::from_secs(2) {
                return Ok(if raw.is_empty() {
                    LineRead::ShutdownBeforeRequest
                } else {
                    LineRead::Eof
                });
            }
        }
        match r.fill_buf() {
            Ok([]) => break,
            Ok(buf) => {
                idle_start = std::time::Instant::now();
                let _ = frame_start.get_or_insert(idle_start);
                let (take, done) = buf
                    .iter()
                    .position(|&b| b == b'\n')
                    .map_or((buf.len(), false), |p| (p + 1, true));
                if raw.len().saturating_add(take) > max_bytes {
                    r.consume(take);
                    return Ok(LineRead::TooLarge);
                }
                raw.extend_from_slice(&buf[..take]);
                r.consume(take);
                if done {
                    break;
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                let shutting_down = shutdown.load(Ordering::Acquire);
                if shutting_down {
                    let started = *shutdown_seen_at.get_or_insert_with(std::time::Instant::now);
                    if raw.is_empty() {
                        return Ok(LineRead::ShutdownBeforeRequest);
                    }
                    if started.elapsed() >= Duration::from_secs(2) {
                        return Ok(LineRead::Eof);
                    }
                }
                if idle_start.elapsed() >= idle_limit {
                    return Ok(LineRead::Eof);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    if raw.is_empty() {
        return Ok(LineRead::Eof);
    }
    Ok(String::from_utf8(raw).map_or(LineRead::InvalidUtf8, LineRead::Line))
}
#[cfg(unix)]
fn check_sock(p: &Path) -> Result<(), Error> {
    if std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(Error::permission_denied("refusing symlink socket"));
    }
    Ok(())
}
#[cfg(unix)]
fn spawn_uds_listener(
    brain: Arc<Brain>,
    shutdown: Arc<AtomicBool>,
) -> Result<UdsOwnerGuard, Error> {
    use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
    use std::os::unix::net::UnixListener;
    let dir = brain.dir();
    let sp = dir.join(OWNER_SOCK_FILE);
    check_sock(&sp)?;
    // Stage socket bind inside a private 0700 subdir so no other local user can connect
    // during the bind-to-chmod window even if the brain directory itself has wider permissions.
    let tmp_dir = dir.join(format!(".gbrain-s.{}", std::process::id()));
    if let Ok(m) = std::fs::symlink_metadata(&tmp_dir) {
        if m.file_type().is_symlink() {
            return Err(Error::permission_denied(
                "refusing symlink socket staging directory",
            ));
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
    {
        use std::os::unix::fs::DirBuilderExt as _;
        let mut db = std::fs::DirBuilder::new();
        db.mode(0o700);
        db.create(&tmp_dir)?;
    }
    if let Err(e) = std::fs::set_permissions(&tmp_dir, std::fs::Permissions::from_mode(0o700)) {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(e.into());
    }
    let tmp = tmp_dir.join("s");
    let lis = match UnixListener::bind(&tmp) {
        Ok(l) => l,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(if e.kind() == std::io::ErrorKind::InvalidInput {
                Error::io(
                    "uds bind",
                    format!(
                        "brain path too long for Unix domain socket sun_path ({} bytes): {}",
                        tmp.as_os_str().len(),
                        tmp.display()
                    ),
                )
            } else {
                Error::io("uds bind", e.to_string())
            });
        }
    };
    if let Err(e) = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)) {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(e.into());
    }
    let tmp_meta = match std::fs::symlink_metadata(&tmp) {
        Ok(m) => m,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err(Error::io("uds metadata", e.to_string()));
        }
    };
    let sock_id = (tmp_meta.dev(), tmp_meta.ino());
    if let Err(e) = std::fs::rename(&tmp, &sp) {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(Error::io("uds rename", e.to_string()));
    }
    let _ = std::fs::remove_dir(&tmp_dir);
    if let Err(e) = lis.set_nonblocking(true) {
        unlink_if_owned(&sp, sock_id);
        return Err(e.into());
    }
    let (sh, active) = (Arc::clone(&shutdown), Arc::new(AtomicUsize::new(0)));
    let peak_clients = Arc::new(AtomicU64::new(0));
    let rejections_total = Arc::new(AtomicU64::new(0));
    let workers: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));
    let workers_guard = Arc::clone(&workers);
    let handle =
        match std::thread::Builder::new()
            .name("gbrain-uds-accept".into())
            .spawn(move || {
                let reply_busy = |mut st: std::os::unix::net::UnixStream, msg: &str| {
                    let _ = st.set_nonblocking(false);
                    let _ = st.set_write_timeout(Some(Duration::from_millis(200)));
                    let _ = write_json(
                        &mut st,
                        &mcp_err(&Value::Null, &Error::owner_unavailable(msg, false)),
                    );
                };
                while !sh.load(Ordering::Acquire) {
                    match lis.accept() {
                        Ok((st, _)) => {
                            let prev = active.fetch_add(1, Ordering::AcqRel);
                            if prev >= MAX_UDS_WORKERS {
                                active.fetch_sub(1, Ordering::AcqRel);
                                let rej = rejections_total.fetch_add(1, Ordering::AcqRel) + 1;
                                brain.record_uds_metrics(peak_clients.load(Ordering::Acquire), rej);
                                reply_busy(st, "owner worker pool saturated");
                                continue;
                            }
                            let now_active = (prev + 1) as u64;
                            let prev_peak = peak_clients.fetch_max(now_active, Ordering::AcqRel);
                            if now_active > prev_peak {
                                brain.record_uds_metrics(
                                    now_active,
                                    rejections_total.load(Ordering::Acquire),
                                );
                            }
                            let st_busy = st.try_clone().ok();
                            let (b, sh_w, act_w) =
                                (Arc::clone(&brain), Arc::clone(&sh), Arc::clone(&active));
                            let Ok(jh) = std::thread::Builder::new()
                            .name("gbrain-uds-worker".into())
                            .spawn(move || {
                                let _guard = WorkerSlotGuard { active: act_w };
                        let _ = st.set_nonblocking(false);
                        let _ = st.set_read_timeout(Some(Duration::from_millis(50)));
                        let _ = st.set_write_timeout(Some(Duration::from_secs(5)));
                        if let Ok(mut w) = st.try_clone() {
                            let mut br = BufReader::new(st);
                            loop {
                                match read_uds_line_shutdown(
                                    &mut br,
                                    MAX_UDS_REQ_BYTES,
                                    &sh_w,
                                    Duration::from_secs(30),
                                ) {
                                    Ok(LineRead::ShutdownBeforeRequest) => {
                                        let _ = write_json(
                                            &mut w,
                                            &mcp_err(
                                                &Value::Null,
                                                &Error::owner_unavailable(
                                                    "owner shutting down before request",
                                                    false,
                                                ),
                                            ),
                                        );
                                        break;
                                    }
                                    Ok(LineRead::TooLarge) => {
                                        let _ = write_json(
                                            &mut w,
                                            &rpc_err(
                                                &Value::Null,
                                                -32600,
                                                "JSON-RPC frame exceeds size limit",
                                            ),
                                        );
                                        let _ = w.shutdown(std::net::Shutdown::Write);
                                        break;
                                    }
                                    Ok(LineRead::InvalidUtf8) => {
                                        if write_json(
                                            &mut w,
                                            &rpc_err(
                                                &Value::Null,
                                                -32700,
                                                "invalid UTF-8 JSON-RPC frame",
                                            ),
                                        )
                                        .is_err()
                                        {
                                            break;
                                        }
                                    }
                                    Ok(LineRead::Line(s)) if !s.trim().is_empty() => {
                                        let out =
                                            serde_json::from_str::<UdsForwardRequest>(s.trim())
                                                .map_or_else(
                                                    |e| {
                                                        Some(rpc_err(
                                                            &Value::Null,
                                                            -32700,
                                                            &e.to_string(),
                                                        ))
                                                    },
                                                    |f| handle_uds_frame(&b, &f),
                                                );
                                        if write_json(&mut w, &out.unwrap_or(Value::Null)).is_err()
                                        {
                                            break;
                                        }
                                    }
                                    Ok(LineRead::Eof | LineRead::Line(_)) | Err(_) => break,
                                }
                                if sh_w.load(Ordering::Acquire) {
                                    break;
                                }
                            }
                        }
                            }) else {
                            active.fetch_sub(1, Ordering::AcqRel);
                            if let Some(s) = st_busy {
                                reply_busy(s, "owner failed to spawn worker");
                            }
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        };
                            let mut wg = workers
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            wg.retain(|h| !h.is_finished());
                            wg.push(jh);
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                        Err(e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::Interrupted
                                    | std::io::ErrorKind::ConnectionAborted
                                    | std::io::ErrorKind::ConnectionReset
                            ) => {}
                        Err(e)
                            if matches!(
                                rustix::io::Errno::from_io_error(&e),
                                Some(
                                    rustix::io::Errno::MFILE
                                        | rustix::io::Errno::NFILE
                                        | rustix::io::Errno::NOBUFS
                                        | rustix::io::Errno::NOMEM
                                )
                            ) || e.kind() == std::io::ErrorKind::OutOfMemory =>
                        {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        Err(_) => break,
                    }
                }
                // Drain any already-queued socket connections cleanly with retryable not_sent before exiting.
                while let Ok((st, _)) = lis.accept() {
                    reply_busy(st, "owner shutting down before request");
                }
            }) {
            Ok(h) => h,
            Err(e) => {
                unlink_if_owned(&sp, sock_id);
                return Err(Error::io("uds accept thread", e.to_string()));
            }
        };
    Ok(UdsOwnerGuard {
        path: sp,
        sock_id,
        shutdown,
        workers: workers_guard,
        handle: Some(handle),
    })
}
#[cfg(unix)]
fn handle_uds_frame(brain: &Brain, fwd: &UdsForwardRequest) -> Option<Value> {
    let id = fwd.rpc.get("id").cloned().unwrap_or(Value::Null);
    if fwd.binary_version != env!("CARGO_PKG_VERSION") {
        let msg = format!(
            "owner '{}' != client '{}'",
            env!("CARGO_PKG_VERSION"),
            fwd.binary_version
        );
        return Some(mcp_err(
            &id,
            &Error::contract_mismatch("binary_version_mismatch", &msg),
        ));
    }
    if fwd.ceiling != "remote" {
        return Some(mcp_err(
            &id,
            &Error::permission_denied("UDS forwarding is downgrade-only: ceiling must be 'remote'"),
        ));
    }
    if fwd.durability != "barrier" && !brain.is_durable() {
        return Some(mcp_err(
            &id,
            &Error::contract_mismatch(
                "durability_mismatch",
                "UDS owner runs durability=barrier (durable=false); refusing full_sync client without consent",
            ),
        ));
    }
    handle_mcp_request(brain, CallerAccess::fail_closed_remote(), &fwd.rpc)
}
#[cfg(unix)]
struct PromotedOwner {
    // Field order guarantees uds drains workers and unlinks .gbrain-owner.sock before brain drops .gbrain-owner.lock.
    uds: UdsOwnerGuard,
    brain: Arc<Brain>,
}
#[cfg(unix)]
enum ConnectOrPromote {
    Stream(std::os::unix::net::UnixStream),
    Promoted(PromotedOwner),
    Unavailable,
}
#[cfg(unix)]
enum StartupOwner {
    SocketPresent,
    Promoted(PromotedOwner),
    Unavailable,
}
#[cfg(unix)]
fn promote_owner(
    dir: &Path,
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
) -> Result<Option<PromotedOwner>, Error> {
    match Brain::open(dir, serve_open_opts(dur, mode, deadline_ms)) {
        Ok(brain) => {
            let b = Arc::new(brain);
            let guard = spawn_uds_listener(Arc::clone(&b), Arc::new(AtomicBool::new(false)))?;
            Ok(Some(PromotedOwner {
                uds: guard,
                brain: b,
            }))
        }
        Err(e) if e.code() == "rust_store_locked" => Ok(None),
        Err(e) => Err(e),
    }
}
#[cfg(unix)]
fn wait_owner_or_promote(
    dir: &Path,
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
    sp: &Path,
) -> Result<StartupOwner, Error> {
    use std::os::unix::fs::FileTypeExt as _;
    for _ in 0..40 {
        check_sock(sp)?;
        if let Ok(meta) = std::fs::symlink_metadata(sp)
            && meta.file_type().is_socket()
        {
            return Ok(StartupOwner::SocketPresent);
        }
        if let Some(p) = promote_owner(dir, dur, mode, deadline_ms)? {
            return Ok(StartupOwner::Promoted(p));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(StartupOwner::Unavailable)
}
#[cfg(unix)]
fn connect_or_promote(
    dir: &Path,
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
    sp: &Path,
) -> Result<ConnectOrPromote, Error> {
    use std::os::unix::net::UnixStream;
    for _ in 0..40 {
        check_sock(sp)?;
        if let Ok(s) = UnixStream::connect(sp) {
            return Ok(ConnectOrPromote::Stream(s));
        }
        if let Some(p) = promote_owner(dir, dur, mode, deadline_ms)? {
            return Ok(ConnectOrPromote::Promoted(p));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(ConnectOrPromote::Unavailable)
}
#[cfg(unix)]
fn serve_as_uds_client<R: BufRead, W: Write>(
    dir: &Path,
    dur: DurabilityMode,
    mode: CompactionMode,
    deadline_ms: Option<u64>,
    reader: &mut R,
    writer: &mut W,
) -> Result<(), Error> {
    let sp = dir.join(OWNER_SOCK_FILE);
    check_sock(&sp)?;
    let mut promoted: Option<PromotedOwner> = None;
    match wait_owner_or_promote(dir, dur, mode, deadline_ms, &sp)? {
        StartupOwner::SocketPresent => {}
        StartupOwner::Promoted(p) => promoted = Some(p),
        StartupOwner::Unavailable => {
            return Err(Error::owner_unavailable(
                "writer locked and owner socket unreachable",
                false,
            ));
        }
    }
    let res = feed_lines_recover(reader, MAX_STDIO_LINE_BYTES, writer, |line, wr| {
        let Ok(rpc) = serde_json::from_str::<Value>(line) else {
            write_json(wr, &rpc_err(&Value::Null, -32700, "invalid JSON-RPC"))?;
            return Ok(true);
        };
        let meth = rpc.get("method").and_then(Value::as_str).unwrap_or("");
        let is_notif = meth == "notifications/initialized"
            || (meth.starts_with("notifications/") && rpc.get("id").is_none());
        let id = rpc.get("id").cloned().unwrap_or(Value::Null);
        let emit_reply = |wr: &mut W, mut v: Value| -> Result<bool, Error> {
            if is_notif {
                return Ok(true);
            }
            if let Some(obj) = v.as_object_mut()
                && obj.get("id").is_none_or(Value::is_null)
                && !id.is_null()
            {
                obj.insert("id".into(), id.clone());
            }
            write_json(wr, &v)?;
            Ok(true)
        };
        if let Some(p) = &promoted {
            if let Some(v) = handle_mcp_request(&p.brain, CallerAccess::fail_closed_remote(), &rpc)
            {
                write_json(wr, &v)?;
            }
            return Ok(true);
        }
        let mut sw = match connect_or_promote(dir, dur, mode, deadline_ms, &sp)? {
            ConnectOrPromote::Stream(s) => s,
            ConnectOrPromote::Promoted(p) => {
                promoted = Some(p);
                if let Some(p_ref) = &promoted
                    && let Some(v) =
                        handle_mcp_request(&p_ref.brain, CallerAccess::fail_closed_remote(), &rpc)
                {
                    write_json(wr, &v)?;
                }
                return Ok(true);
            }
            ConnectOrPromote::Unavailable => {
                return emit_reply(
                    wr,
                    mcp_err(
                        &id,
                        &Error::owner_unavailable("owner socket unreachable before send", false),
                    ),
                );
            }
        };
        let _ = sw.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = sw.set_write_timeout(Some(Duration::from_secs(30)));
        let mut sr = BufReader::new(sw.try_clone()?);
        let fwd = UdsForwardRequest {
            binary_version: env!("CARGO_PKG_VERSION").into(),
            ceiling: "remote".into(),
            durability: if dur == DurabilityMode::Barrier {
                "barrier".into()
            } else {
                "full_sync".into()
            },
            rpc,
        };
        if write_json(&mut sw, &serde_json::to_value(fwd).unwrap_or(Value::Null)).is_err() {
            // Owner may have written a pre-sent retryable not_sent frame (reply_busy) before closing.
            if let Ok(LineRead::Line(resp)) = read_line_capped(&mut sr, MAX_UDS_RESP_BYTES)
                && let Ok(v) = serde_json::from_str::<Value>(resp.trim())
                && !v.is_null()
            {
                return emit_reply(wr, v);
            }
            return emit_reply(
                wr,
                mcp_err(
                    &id,
                    &Error::owner_unavailable("owner socket write failed", true),
                ),
            );
        }
        match read_line_capped(&mut sr, MAX_UDS_RESP_BYTES) {
            Ok(LineRead::Line(resp)) => match serde_json::from_str::<Value>(resp.trim()) {
                Ok(Value::Null) => Ok(true),
                Ok(v) => emit_reply(wr, v),
                Err(_) => emit_reply(
                    wr,
                    mcp_err(
                        &id,
                        &Error::owner_unavailable("corrupt owner socket response", true),
                    ),
                ),
            },
            Ok(LineRead::TooLarge) => emit_reply(
                wr,
                mcp_err(
                    &id,
                    &Error::io("uds response", "owner response exceeded frame limit"),
                ),
            ),
            _ => emit_reply(
                wr,
                mcp_err(
                    &id,
                    &Error::owner_unavailable("owner socket disconnected mid-request", true),
                ),
            ),
        }
    });
    if let Some(p) = promoted.take() {
        drop(p.uds);
        if let Ok(b) = Arc::try_unwrap(p.brain) {
            let _ = b.close();
        }
    }
    res
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn pass9_uds_listener_refuses_symlink_staging_dir() {
        let root = std::env::temp_dir().join(format!("gbrain-p9-uds-sym-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let brain_dir = root.join("brain");
        let ext_dir = root.join("ext");
        std::fs::create_dir_all(&brain_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();
        let brain = Arc::new(Brain::open(&brain_dir, OpenOptions::default()).unwrap());
        let staging = brain_dir.join(format!(".gbrain-s.{}", std::process::id()));
        symlink(&ext_dir, &staging).unwrap();
        let err = spawn_uds_listener(brain, Arc::new(AtomicBool::new(false)))
            .err()
            .expect("symlink staging dir must fail");
        assert_eq!(err.code(), "permission_denied");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pass19_read_uds_line_shutdown_aborts_slow_drip_frame_at_deadline() {
        struct DripReader {
            rem: usize,
        }
        impl std::io::Read for DripReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.rem == 0 {
                    return Ok(0);
                }
                std::thread::sleep(Duration::from_millis(20));
                self.rem -= 1;
                buf[0] = b'a';
                Ok(1)
            }
        }
        let mut br = BufReader::with_capacity(1, DripReader { rem: 50 });
        let shutdown = AtomicBool::new(false);
        let t0 = std::time::Instant::now();
        let res =
            read_uds_line_shutdown(&mut br, 1024, &shutdown, Duration::from_millis(80)).unwrap();
        assert!(matches!(res, LineRead::Eof));
        assert!(t0.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn pass19_uds_worker_breaks_on_blank_line_and_shuts_down_promptly() {
        use std::io::Read as _;
        use std::os::unix::net::UnixStream;
        let root = std::env::temp_dir().join(format!("gbrain-p19-uds-blk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let brain_dir = root.join("brain");
        std::fs::create_dir_all(&brain_dir).unwrap();
        let brain = Arc::new(Brain::open(&brain_dir, OpenOptions::default()).unwrap());
        let shutdown = Arc::new(AtomicBool::new(false));
        let guard = spawn_uds_listener(Arc::clone(&brain), Arc::clone(&shutdown)).unwrap();
        let sock_path = brain_dir.join(OWNER_SOCK_FILE);

        // 1. While listener stays alive, sending a blank line closes the worker socket immediately (EOF).
        let mut blank_client = UnixStream::connect(&sock_path).unwrap();
        blank_client
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        blank_client.write_all(b"\n").unwrap();
        blank_client.flush().unwrap();
        let mut eof_buf = Vec::new();
        assert_eq!(blank_client.read_to_end(&mut eof_buf).unwrap(), 0);

        // 2. Synchronize spam_client with one error frame before streaming continuously and dropping guard.
        let stop_spam = Arc::new(AtomicBool::new(false));
        let stop_spam_c = Arc::clone(&stop_spam);
        let mut spam_client = UnixStream::connect(&sock_path).unwrap();
        spam_client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        spam_client.write_all(b"{bad}\n").unwrap();
        spam_client.flush().unwrap();
        let mut first_err = String::new();
        let mut spam_reader = BufReader::new(spam_client.try_clone().unwrap());
        assert!(spam_reader.read_line(&mut first_err).unwrap() > 0);
        let _ = spam_client.set_write_timeout(Some(Duration::from_millis(200)));
        let spammer = std::thread::spawn(move || {
            while !stop_spam_c.load(Ordering::Acquire) {
                if spam_client.write_all(b"{bad}\n").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        let t0 = std::time::Instant::now();
        drop(guard);
        assert!(t0.elapsed() < Duration::from_secs(2));
        stop_spam.store(true, Ordering::Release);
        let _ = spammer.join();
        let _ = std::fs::remove_dir_all(&root);
    }
}
