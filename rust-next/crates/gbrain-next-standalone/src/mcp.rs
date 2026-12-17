//! Keyless MCP JSON-RPC 2.0 stdio server (`gbrain-next serve`) and `.gbrain-owner.sock` UDS forwarding.

use std::io::{BufRead, BufReader, Read as _, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use gbrain_next::{
    Brain, DeleteMode, Error, OpenOptions, PutPageRequest, ScopedBrain, TrustBoundary,
};
use gbrain_next_domain::{
    CallerAccess, EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageSlug, RequestId, SourceNamespace,
    WireCallerAccess,
};
use gbrain_next_index::SearchRequest;
use gbrain_next_storage::DurabilityMode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::stdio_rpc::{MAX_STDIO_LINE_BYTES, MCP_PROTOCOL_VERSION as MCP_SPEC_VERSION};

/// Filename of the single-owner UDS forwarding socket inside the brain directory.
pub const OWNER_SOCK_FILE: &str = ".gbrain-owner.sock";
/// Pinned MCP contract protocol version.
pub const MCP_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
struct UdsForwardRequest {
    binary_version: String,
    ceiling: String,
    #[serde(default)]
    caller: Option<WireCallerAccess>,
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
        "entity" => "MEMORY_VERBS v1: read entity page, links, backlinks, aliases." ["slug"];
        "find_pages" => "Find visible pages by name, prefix, substring, or glob." ["pattern"];
        "forget" => "MEMORY_VERBS v1: withdraw a matching active fact from an entity." ["entity_slug", "claim"];
        "get_backlinks" => "List visible inbound backlinks to a page." ["slug"];
        "get_page" => "Read a visible page or bounded slice (#line=A-B or section_id)." ["slug"];
        "get_page_versions" => "Page revision metadata (history diff unavailable in keyless M2a)." ["slug"];
        "get_timeline" => "List visible pages newest-first with deterministic W32 byte ties." [];
        "get_write_request" => "Inspect durable idempotency receipt for a request_id." ["request_id"];
        "list_pages" => "List visible pages with optional source/type filters." [];
        "put_page" => "Upsert a visible page with Markdown body and wiki-link extraction." ["slug", "title", "body"];
        "query" => "Query the brain with keyless BM25 lexical ranking." ["query"];
        "recall" => "MEMORY_VERBS v1: recall relevant visible chunks via keyless BM25." ["query"];
        "remember" => "MEMORY_VERBS v1: save a provenance-tagged fact on an entity." ["entity_slug", "fact"];
        "remove_link" => "Remove a typed outbound link edge." ["from_slug", "to_slug", "kind"];
        "resolve_alias" => "Resolve Unicode-normalized alias with W186 collision flags." ["alias"];
        "search" => "Search visible pages using keyless BM25 lexical scoring." ["query"];
    }
}

/// Runs `gbrain-next serve` over `stdin`/`stdout`, owning or forwarding via `.gbrain-owner.sock`.
pub fn run_serve<R: BufRead, W: Write>(
    dir: &Path,
    dur: DurabilityMode,
    reader: R,
    mut writer: W,
) -> Result<(), Error> {
    match Brain::open(dir, OpenOptions::default().with_durability(dur)) {
        Ok(brain) => {
            let brain = Arc::new(brain);
            let shutdown = Arc::new(AtomicBool::new(false));
            #[cfg(unix)]
            let _uds = spawn_uds_listener(Arc::clone(&brain), Arc::clone(&shutdown))?;
            let res = feed_lines(reader, |line| {
                let resp = match serde_json::from_str::<Value>(line) {
                    Ok(r) => handle_mcp_request(&brain, CallerAccess::fail_closed_remote(), &r),
                    Err(e) => Some(rpc_err(&Value::Null, -32700, &format!("parse error: {e}"))),
                };
                if let Some(v) = resp {
                    write_json(&mut writer, &v)?;
                }
                Ok(true)
            });
            shutdown.store(true, Ordering::Release);
            res
        }
        #[cfg(unix)]
        Err(err) if err.code() == "rust_store_locked" => serve_as_uds_client(dir, reader, writer),
        Err(err) => Err(err),
    }
}

fn mcp_res(id: &Value, err: bool, p: &Value) -> Value {
    let txt = serde_json::to_string(p).unwrap_or_default();
    json!({ "jsonrpc": "2.0", "id": id, "result": { "isError": err, "content": [{ "type": "text", "text": txt }], "structuredContent": p } })
}
fn mcp_err(id: &Value, err: &Error) -> Value {
    mcp_res(
        id,
        true,
        &serde_json::to_value(err.to_envelope(true)).unwrap_or(Value::Null),
    )
}
fn rpc_err(id: &Value, code: i32, msg: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } })
}

/// Dispatches a single MCP JSON-RPC 2.0 request strictly through a fail-closed `RemoteHandle`.
pub fn handle_mcp_request(brain: &Brain, caller: CallerAccess, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let m = gs(req, "method").unwrap_or("");
    if m == "notifications/initialized" || (m.starts_with("notifications/") && id.is_none()) {
        return None;
    }
    let id_v = id.unwrap_or(Value::Null);
    let out = match m {
        "initialize" => {
            json!({ "jsonrpc": "2.0", "id": id_v, "result": { "protocolVersion": MCP_SPEC_VERSION, "protocol_version": MCP_PROTOCOL_VERSION, "capabilities": { "tools": {} }, "serverInfo": { "name": "gbrain-next", "version": env!("CARGO_PKG_VERSION"), "engine": "redb_keyless", "ceiling": "remote", "schema_fingerprint_fnv1a": EXPECTED_SCHEMA_FINGERPRINT_FNV1A } } })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id_v, "result": {} }),
        "tools/list" => {
            json!({ "jsonrpc": "2.0", "id": id_v, "result": { "tools": pinned_mcp_tools() } })
        }
        "tools/call" => {
            let p = req.get("params").unwrap_or(&Value::Null);
            let Some(name) = gs(p, "name") else {
                return Some(mcp_err(
                    &id_v,
                    &Error::invalid_argument("name", "missing tool name"),
                ));
            };
            let args = p.get("arguments").unwrap_or(&Value::Null);
            if gs(args, "ceiling").is_some_and(|c| c != "remote") {
                return Some(mcp_err(
                    &id_v,
                    &Error::permission_denied("remote MCP cannot widen ceiling"),
                ));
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

fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
fn req_s<'a>(v: &'a Value, k: &str) -> Result<&'a str, Error> {
    gs(v, k).ok_or_else(|| Error::invalid_argument(k, "missing required string"))
}
fn to_v<T: Serialize>(r: T) -> Result<Value, Error> {
    serde_json::to_value(r).map_err(|e| Error::io("json", e.to_string()))
}

/// Shared scoped operation dispatcher reused by both CLI (`LocalHandle`) and MCP (`RemoteHandle`).
pub fn dispatch_scoped<T: TrustBoundary>(
    h: &ScopedBrain<T>,
    name: &str,
    a: &Value,
) -> Result<Value, Error> {
    let ns = |d| SourceNamespace::new(gs(a, "source").unwrap_or(d));
    let opt_ns = || gs(a, "source").map(SourceNamespace::new).transpose();
    let rid = || gs(a, "request_id").map(RequestId::new).transpose();
    let sl = |k| -> Result<PageSlug, Error> { Ok(PageSlug::new(req_s(a, k)?)?) };
    let fl = |k| a.get(k).and_then(Value::as_bool).unwrap_or(false);
    let num = |k| a.get(k).and_then(Value::as_u64);
    let lim = |d| num("limit").unwrap_or(d) as usize;
    let pt = || gs(a, "page_type").map(str::to_owned);
    match name {
        "put_page" => {
            let mut r = PutPageRequest::new(
                ns("notes")?,
                sl("slug")?,
                req_s(a, "title")?,
                req_s(a, "body")?,
            );
            if let Some(p) = gs(a, "page_type") {
                p.clone_into(&mut r.page_type);
            }
            if let Some(xs) = a.get("aliases").and_then(Value::as_array) {
                for x in xs.iter().filter_map(Value::as_str) {
                    r.aliases.push(x.to_owned());
                }
            }
            r.request_id = rid()?;
            to_v(h.put_page(r)?)
        }
        "edit_page" => to_v(h.edit_page(
            &ns("notes")?,
            &sl("slug")?,
            gs(a, "old_text"),
            req_s(a, "new_text")?,
            rid()?,
        )?),
        "delete_page" => {
            let m = if fl("purge") {
                DeleteMode::Purge {
                    confirm_purge: fl("confirm_purge"),
                }
            } else {
                DeleteMode::Soft
            };
            to_v(h.delete_page(&ns("notes")?, &sl("slug")?, m, rid()?)?)
        }
        "get_page" => {
            let (spec, s) = (req_s(a, "slug")?, ns("notes")?);
            let sid = num("section_id").and_then(|v| u16::try_from(v).ok());
            let lr = num("line_from")
                .zip(num("line_to"))
                .map(|(x, y)| (x as usize, y as usize));
            if spec.contains('#') || sid.is_some() || lr.is_some() {
                to_v(h.get_page_slice(&s, spec, lr, sid)?)
            } else {
                to_v(h.get_page(&s, &PageSlug::new(spec)?)?)
            }
        }
        "search" | "query" | "recall" => {
            if gs(a, "match") == Some("vector") || fl("vector_only") {
                return Err(Error::capability_unsupported(
                    "dense_vectors_m2b",
                    "Dense vector search ships in M2b.",
                ));
            }
            let mut q = SearchRequest::new(req_s(a, "query")?, lim(10).clamp(1, 200));
            q.source_filter = opt_ns()?;
            Ok(json!({ "search_mode": "bm25_lexical_keyless", "response": h.search(&q)? }))
        }
        "list_pages" => to_v(h.list_pages(
            opt_ns()?.as_ref(),
            pt().as_deref(),
            fl("include_deleted"),
            lim(50),
        )?),
        "find_pages" => to_v(h.find_pages(
            req_s(a, "pattern")?,
            opt_ns()?.as_ref(),
            pt().as_deref(),
            lim(50),
        )?),
        "entity" => {
            let (src, slug) = (ns("notes")?, sl("slug")?);
            Ok(
                json!({ "memory_verbs_version": 1, "entity": h.get_page(&src, &slug)?, "backlinks": h.backlinks_to(&src, &slug)? }),
            )
        }
        "get_links" => to_v(h.links_from(&ns("notes")?, &sl("slug")?)?),
        "get_backlinks" => to_v(h.backlinks_to(&ns("notes")?, &sl("slug")?)?),
        "add_link" | "remove_link" => {
            let to_src = gs(a, "to_source").map(SourceNamespace::new).transpose()?;
            let (fs, fsl, tsl, k, r) = (
                ns("notes")?,
                sl("from_slug")?,
                sl("to_slug")?,
                req_s(a, "kind")?,
                rid()?,
            );
            to_v(if name == "add_link" {
                h.add_link(&fs, &fsl, to_src.as_ref(), &tsl, k, r)?
            } else {
                h.remove_link(&fs, &fsl, to_src.as_ref(), &tsl, k, r)?
            })
        }
        "get_timeline" => to_v(h.timeline(opt_ns()?.as_ref(), None, lim(50))?),
        "resolve_alias" => to_v(h.resolve_alias(req_s(a, "alias")?)?),
        "remember" => to_v(h.remember(
            (&ns("people")?, &sl("entity_slug")?),
            req_s(a, "fact")?,
            gs(a, "kind").unwrap_or("fact"),
            gs(a, "content_origin").unwrap_or("user_said"),
            gs(a, "provenance").unwrap_or("mcp"),
            rid()?,
        )?),
        "forget" => to_v(h.forget(
            &ns("people")?,
            &sl("entity_slug")?,
            req_s(a, "claim")?,
            gs(a, "reason").unwrap_or("user_requested"),
            rid()?,
        )?),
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
        other => Err(Error::invalid_argument(
            "tool",
            format!("unknown_tool: '{other}'"),
        )),
    }
}

fn read_capped<R: BufRead>(r: &mut R, buf: &mut String) -> Result<usize, Error> {
    buf.clear();
    let n = r
        .by_ref()
        .take(MAX_STDIO_LINE_BYTES as u64 + 1)
        .read_line(buf)?;
    if n > MAX_STDIO_LINE_BYTES {
        return Err(Error::invalid_argument(
            "frame",
            "JSON-RPC line exceeds 1 MiB",
        ));
    }
    Ok(n)
}
fn feed_lines<R: BufRead>(
    mut r: R,
    mut f: impl FnMut(&str) -> Result<bool, Error>,
) -> Result<(), Error> {
    let mut s = String::new();
    while read_capped(&mut r, &mut s)? > 0 {
        if !s.trim().is_empty() && !f(s.trim())? {
            break;
        }
    }
    Ok(())
}
fn write_json<W: Write>(w: &mut W, val: &Value) -> Result<(), Error> {
    writeln!(w, "{}", serde_json::to_string(val).unwrap_or_default())?;
    Ok(w.flush()?)
}

#[cfg(unix)]
struct UdsOwnerGuard(std::path::PathBuf, Arc<AtomicBool>);
#[cfg(unix)]
impl Drop for UdsOwnerGuard {
    fn drop(&mut self) {
        self.1.store(true, Ordering::Release);
        let _ = std::fs::remove_file(&self.0);
    }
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
    use std::os::unix::fs::PermissionsExt as _;
    use std::os::unix::net::UnixListener;
    let sp = brain.dir().join(OWNER_SOCK_FILE);
    check_sock(&sp)?;
    let _ = std::fs::remove_file(&sp);
    let lis = UnixListener::bind(&sp).map_err(|e| Error::io("uds bind", e.to_string()))?;
    std::fs::set_permissions(&sp, std::fs::Permissions::from_mode(0o600))?;
    lis.set_nonblocking(true)?;
    let sh = Arc::clone(&shutdown);
    std::thread::spawn(move || {
        while !sh.load(Ordering::Acquire) {
            match lis.accept() {
                Ok((st, _)) => {
                    let b = Arc::clone(&brain);
                    std::thread::spawn(move || {
                        if st.set_nonblocking(false).is_ok()
                            && let Ok(mut w) = st.try_clone()
                        {
                            let _ = feed_lines(BufReader::new(st), |l| {
                                let out = serde_json::from_str::<UdsForwardRequest>(l).map_or_else(
                                    |e| Some(rpc_err(&Value::Null, -32700, &e.to_string())),
                                    |f| handle_uds_frame(&b, f),
                                );
                                write_json(&mut w, &out.unwrap_or(Value::Null))?;
                                Ok(true)
                            });
                        }
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break,
            }
        }
    });
    Ok(UdsOwnerGuard(sp, shutdown))
}
#[cfg(unix)]
fn handle_uds_frame(brain: &Brain, fwd: UdsForwardRequest) -> Option<Value> {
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
    let caller = match fwd.caller {
        Some(w) => match CallerAccess::from_wire(w) {
            Ok(c) => c,
            Err(e) => return Some(mcp_err(&id, &Error::from(e))),
        },
        None => CallerAccess::fail_closed_remote(),
    };
    handle_mcp_request(brain, caller, &fwd.rpc)
}
#[cfg(unix)]
fn serve_as_uds_client<R: BufRead, W: Write>(
    dir: &Path,
    reader: R,
    mut writer: W,
) -> Result<(), Error> {
    use std::os::unix::net::UnixStream;
    let sp = dir.join(OWNER_SOCK_FILE);
    check_sock(&sp)?;
    let mut sock = None;
    for _ in 0..20 {
        if let Ok(s) = UnixStream::connect(&sp) {
            sock = Some(s);
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let Some(mut sw) = sock else {
        return Err(Error::io(
            "owner_unavailable",
            "writer locked and owner socket unreachable",
        ));
    };
    let (mut sr, mut resp) = (BufReader::new(sw.try_clone()?), String::new());
    feed_lines(reader, |line| {
        let Ok(rpc) = serde_json::from_str::<Value>(line) else {
            write_json(
                &mut writer,
                &rpc_err(&Value::Null, -32700, "invalid JSON-RPC"),
            )?;
            return Ok(true);
        };
        let fwd = UdsForwardRequest {
            binary_version: env!("CARGO_PKG_VERSION").into(),
            ceiling: "remote".into(),
            caller: None,
            rpc,
        };
        write_json(&mut sw, &serde_json::to_value(fwd).unwrap_or(Value::Null))?;
        if read_capped(&mut sr, &mut resp)? == 0 {
            return Ok(false);
        }
        if let Ok(v) = serde_json::from_str::<Value>(&resp)
            && !v.is_null()
        {
            write_json(&mut writer, &v)?;
        }
        Ok(true)
    })
}
