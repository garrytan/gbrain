//! Comprehensive M2a-3 integration contract tests for CLI, setup, `PGLite` migration,
//! keyless MCP stdio server, `.gbrain-owner.sock` UDS forwarding, and 5-axis ledger.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use gbrain_next::{Brain, OpenOptions};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use gbrain_next_domain::{
    CallerAccess, EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageSlug, Principal, SourceNamespace,
    WireCallerAccess,
};
use gbrain_next_index::SearchRequest;
use gbrain_next_standalone::mcp::{OWNER_SOCK_FILE, handle_mcp_request, pinned_mcp_tools};
use gbrain_next_standalone::migrate::directory_tree_digest;
use serde_json::{Value, json};
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
struct TempDir(PathBuf);
impl TempDir {
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn tempdir() -> std::io::Result<TempDir> {
    let p = std::env::temp_dir().join(format!(
        "gb-m2a3-t-{}-{}",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&p)?;
    Ok(TempDir(p))
}

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_gbrain-next")
}

fn run_cli(args: &[&str]) -> (i32, String, String) {
    let out = Command::new(bin()).args(args).output().expect("spawn cli");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn run_cli_json(args: &[&str]) -> (i32, Value, String) {
    let (code, stdout, stderr) = run_cli(args);
    let parsed: Value = serde_json::from_str(stdout.trim()).unwrap_or_else(|e| {
        panic!("invalid JSON (exit={code}): {e}\nstdout={stdout}\nstderr={stderr}")
    });
    (code, parsed, stderr)
}

#[test]
fn cli_end_to_end_crud_slices_links_aliases_memory_verbs_idempotency_and_consent() {
    let dir = tempdir().unwrap();
    let b = dir.path().to_str().unwrap();

    // init with --durability barrier emits explicit stderr notice and durable=false
    let (code, init_v, stderr) =
        run_cli_json(&["init", "--brain", b, "--durability", "barrier", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(init_v["durable"], false);
    assert!(stderr.contains("durable=false"));

    // full-sync doctor
    let (code, doc_v, _) = run_cli_json(&["doctor", "--brain", b, "--json"]);
    assert_eq!(code, 0);
    assert_eq!(doc_v["ok"], true);
    assert_eq!(
        doc_v["abi"]["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );

    // put with idempotency request-id + aliases + multi-section body
    let body =
        "# Alpha\n\nIntro line.\n\n## Architecture\n\nLinks [[beta-doc]].\nDetail token zq4419.";
    let (code, p1, _) = run_cli_json(&[
        "put",
        "alpha-doc",
        "--brain",
        b,
        "--source",
        "notes",
        "--title",
        "Alpha Doc",
        "--body",
        body,
        "--alias",
        "Caf\u{00e9} Shared",
        "--request-id",
        "cli-req-1",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(p1["idempotent_replay"], false);

    // identical replay returns same epoch & idempotent_replay=true
    let (code, p1_rep, _) = run_cli_json(&[
        "put",
        "alpha-doc",
        "--brain",
        b,
        "--source",
        "notes",
        "--title",
        "Alpha Doc",
        "--body",
        body,
        "--alias",
        "Caf\u{00e9} Shared",
        "--request-id",
        "cli-req-1",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(p1_rep["idempotent_replay"], true);
    assert_eq!(p1_rep["epoch"], p1["epoch"]);

    // write-request lookup
    let (code, wr, _) = run_cli_json(&["write-request", "cli-req-1", "--brain", b, "--json"]);
    assert_eq!(code, 0);
    assert_eq!(wr["status"], "committed");

    // second page + W186 colliding Unicode alias
    let (code, _, _) = run_cli_json(&[
        "put",
        "beta-doc",
        "--brain",
        b,
        "--source",
        "notes",
        "--title",
        "Beta Doc",
        "--body",
        "# Beta\n\nSecond page.",
        "--json",
    ]);
    assert_eq!(code, 0);
    let (code, _, _) = run_cli_json(&[
        "alias",
        "add",
        "beta-doc",
        "Cafe\u{0301} Shared",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    let (code, al, _) = run_cli_json(&[
        "resolve-alias",
        "CAFE\u{0301} shared",
        "--brain",
        b,
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(al["collision"], true);
    assert_eq!(al["matches"].as_array().unwrap().len(), 2);

    // #line= slice and --section slice
    let (code, sl_line, _) = run_cli_json(&[
        "get",
        "alpha-doc#line=1-3",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(sl_line["truncated"], true);
    assert!(sl_line["content"].as_str().unwrap().contains("Intro line."));

    let (code, sl_sec, _) = run_cli_json(&[
        "get",
        "alpha-doc",
        "--section",
        "1",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert!(sl_sec["content"].as_str().unwrap().contains("zq4419"));

    // search + hybrid notice + vector refusal
    let (code, srch, stderr) = run_cli_json(&[
        "search", "zq4419", "--match", "hybrid", "--brain", b, "--json",
    ]);
    assert_eq!(code, 0);
    assert!(stderr.contains("keyless mode active"));
    assert_eq!(srch["search_mode"], "bm25_lexical_keyless");
    assert_ne!(srch["response"]["hits"].as_array().unwrap().len(), 0);

    let (code, vec_err, _) = run_cli_json(&[
        "search", "zq4419", "--match", "vector", "--brain", b, "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(vec_err["code"], "engine_capability_missing");

    // edit + links + backlinks + add-link + remove-link + list + find + timeline
    let (code, _, _) = run_cli_json(&[
        "edit",
        "beta-doc",
        "--old",
        "Second page.",
        "--new",
        "Updated second page.",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);

    let (code, _, _) = run_cli_json(&[
        "add-link",
        "beta-doc",
        "alpha-doc",
        "--kind",
        "depends_on",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    let (code, bl, _) = run_cli_json(&[
        "backlinks",
        "alpha-doc",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(bl.as_array().unwrap().len(), 1);
    let (code, _, _) = run_cli_json(&[
        "remove-link",
        "beta-doc",
        "alpha-doc",
        "--kind",
        "depends_on",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);

    let (code, found, _) = run_cli_json(&["find", "alpha*", "--brain", b, "--json"]);
    assert_eq!(code, 0);
    assert_eq!(found.as_array().unwrap().len(), 1);

    let (code, tl, _) = run_cli_json(&["timeline", "--brain", b, "--json"]);
    assert_eq!(code, 0);
    assert_eq!(tl.as_array().unwrap().len(), 2);

    // remember + forget + fact_withdrawn refusal
    let (code, rem, _) = run_cli_json(&[
        "remember",
        "Prefers",
        "keyless",
        "Rust",
        "--entity",
        "alice-example",
        "--provenance",
        "chat-1",
        "--brain",
        b,
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(rem["already_present"], false);

    let (code, fgt, _) = run_cli_json(&[
        "forget",
        "keyless",
        "Rust",
        "--entity",
        "alice-example",
        "--reason",
        "retracted",
        "--brain",
        b,
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(fgt["withdrawn_count"], 1);
    assert!(
        fgt["erasure_note"]
            .as_str()
            .unwrap()
            .contains("not physically erased")
    );

    let (code, res_err, _) = run_cli_json(&[
        "remember",
        "Prefers",
        "keyless",
        "Rust",
        "--entity",
        "alice-example",
        "--brain",
        b,
        "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(res_err["code"], "fact_withdrawn");

    // index compact + export --dir (distinct from --brain!)
    let (code, cmp, _) = run_cli_json(&["index", "compact", "--brain", b, "--json"]);
    assert_eq!(code, 0);
    assert!(cmp["latest_epoch"].as_u64().unwrap() >= 1);

    let exp_dir = tempdir().unwrap();
    let (code, exp, _) = run_cli_json(&[
        "export",
        "--brain",
        b,
        "--dir",
        exp_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(exp["pages_exported"], 3);
    assert!(exp_dir.path().join("notes/alpha-doc.md").is_file());

    // delete --purge without --confirm-purge MUST refuse exit 3 (confirmation_required)
    let (code, del_ref, _) = run_cli_json(&[
        "delete", "beta-doc", "--purge", "--brain", b, "--source", "notes", "--json",
    ]);
    assert_eq!(code, 3);
    assert_eq!(del_ref["code"], "confirmation_required");
    assert_eq!(del_ref["exit_code"], 3);

    // delete --purge --confirm-purge succeeds
    let (code, del_ok, _) = run_cli_json(&[
        "delete",
        "beta-doc",
        "--purge",
        "--confirm-purge",
        "--brain",
        b,
        "--source",
        "notes",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(del_ok["purged"], true);

    // offline error registry lookup
    let (code, errs, _) = run_cli_json(&["errors", "--json"]);
    assert_eq!(code, 0);
    assert!(errs.as_array().unwrap().len() >= 15);
    let (code, one_err, _) = run_cli_json(&["errors", "rust_store_locked", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(one_err["code"], "rust_store_locked");
}

#[test]
fn setup_coexistence_isolation_and_takeover_exit3_consent() {
    let dir = tempdir().unwrap();
    let cfg = tempdir().unwrap();
    let brain_next = dir.path().join(".gbrain-next");
    let legacy_brain = dir.path().join(".gbrain");
    fs::create_dir_all(&legacy_brain).unwrap();
    fs::write(legacy_brain.join("sentinel.txt"), "do-not-touch").unwrap();
    let legacy_before = directory_tree_digest(&legacy_brain).unwrap();

    // Default setup claude-code coexists cleanly and runs turn-2 recall smoke
    let (code, cc, _) = run_cli_json(&[
        "setup",
        "claude-code",
        "--brain",
        brain_next.to_str().unwrap(),
        "--config-dir",
        cfg.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(cc["ok"], true);
    assert_eq!(cc["server_name"], "gbrain-next");
    assert_eq!(cc["turn2_recall_smoke_ok"], true);
    assert_eq!(cc["legacy_gbrain_untouched"], true);
    assert!(cfg.path().join("claude-code-mcp.json").is_file());

    // Default setup codex writes codex-mcp.toml cleanly
    let (code, cx, _) = run_cli_json(&[
        "setup",
        "codex",
        "--brain",
        brain_next.to_str().unwrap(),
        "--config-dir",
        cfg.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(cx["ok"], true);
    assert!(cfg.path().join("codex-mcp.toml").is_file());

    // Takeover without --confirm-takeover MUST exit 3
    let (code, ref1, _) = run_cli_json(&[
        "setup",
        "claude-code",
        "--brain",
        brain_next.to_str().unwrap(),
        "--name",
        "gbrain",
        "--json",
    ]);
    assert_eq!(code, 3);
    assert_eq!(ref1["code"], "confirmation_required");

    // Pointing setup at legacy ~/.gbrain without --confirm-takeover MUST exit 3
    let (code, ref2, _) = run_cli_json(&[
        "setup",
        "claude-code",
        "--brain",
        legacy_brain.to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 3);
    assert_eq!(ref2["code"], "confirmation_required");

    // Legacy ~/.gbrain is bit-for-bit untouched
    assert_eq!(legacy_before, directory_tree_digest(&legacy_brain).unwrap());
}

#[test]
fn pglite_migration_read_only_sha256_zero_mutation_and_acl_preservation() {
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();

    // 1) export.json with public + private ACL pages, aliases, explicit links, timestamps
    let bundle = json!({
        "pages": [
            {
                "source": "work",
                "slug": "acme-example",
                "page_type": "company",
                "title": "Acme Example",
                "body": "# Acme Example\n\nPublic roadmap delta42 linking [[alice-example]].",
                "effective_date_us": 1_700_000_002 * 1_000_000_i64,
                "aliases": ["Acme Corp"],
                "links": [{"to_slug": "alice-example", "link_type": "employs"}]
            },
            {
                "source": "work",
                "slug": "alice-example",
                "page_type": "person",
                "title": "Alice Example",
                "body": "# Alice Example\n\nPrivate compensation token secret9981.",
                "effective_date_us": 1_700_000_001 * 1_000_000_i64,
                "aliases": ["Alice E."],
                "policy": {
                    "is_private": false,
                    "readable_by": ["member:alice-example"]
                }
            }
        ]
    });
    fs::write(src_dir.path().join("export.json"), bundle.to_string()).unwrap();
    let before = directory_tree_digest(src_dir.path()).unwrap();

    // dry-run first
    let (code, dry, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--dry-run",
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(dry["dry_run"], true);
    assert_eq!(dry["pages_source"], 2);
    assert_eq!(dry["pages_migrated"], 0);

    // full migration
    let (code, rep, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0);
    assert_eq!(rep["ok"], true);
    assert_eq!(rep["parity_100_percent"], true);
    assert_eq!(rep["pages_migrated"], 2);
    assert_eq!(rep["acl_policies_preserved"], 1);
    assert_eq!(rep["timeline_parity_ok"], true);
    assert_eq!(rep["source_digest_before"], before);
    assert_eq!(rep["source_digest_after"], before);
    assert_eq!(directory_tree_digest(src_dir.path()).unwrap(), before);

    // Verify ACL preservation on migrated brain (W1 positive + negative controls!)
    let brain = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
    let anon = brain.remote_anonymous();
    assert_ne!(
        anon.search(&SearchRequest::new("delta42", 5))
            .unwrap()
            .hits
            .len(),
        0
    );
    assert_eq!(
        anon.search(&SearchRequest::new("secret9981", 5))
            .unwrap()
            .hits
            .len(),
        0
    );
    assert!(
        anon.get_page(
            &SourceNamespace::new("work").unwrap(),
            &PageSlug::new("alice-example").unwrap()
        )
        .is_err()
    );

    let alice = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_ne!(
        alice
            .search(&SearchRequest::new("secret9981", 5))
            .unwrap()
            .hits
            .len(),
        0
    );

    // 2) Raw PG_VERSION directory refuses safely without mutating source
    let pg_raw = tempdir().unwrap();
    fs::write(pg_raw.path().join("PG_VERSION"), "16\n").unwrap();
    let pg_before = directory_tree_digest(pg_raw.path()).unwrap();
    let (code, pg_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        pg_raw.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(pg_err["code"], "engine_capability_missing");
    assert_eq!(directory_tree_digest(pg_raw.path()).unwrap(), pg_before);
}

#[test]
fn mcp_serve_pinned_tools_memory_verbs_refusals_and_remote_ceiling() {
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();

    // Pinned 20-tool catalog sorted & deterministic
    let tools = pinned_mcp_tools();
    assert_eq!(tools.len(), 20);
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"remember"));
    assert!(names.contains(&"recall"));
    assert!(names.contains(&"entity"));
    assert!(names.contains(&"forget"));
    assert!(names.contains(&"put_page"));
    assert!(names.contains(&"get_page"));
    assert!(names.contains(&"get_links"));

    let call = |id: u64, name: &str, args: Value| -> Value {
        handle_mcp_request(
            &brain,
            CallerAccess::fail_closed_remote(),
            &json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": name, "arguments": args } }),
        )
        .expect("rpc response")
    };

    // initialize returns protocol metadata + schema digest + remote ceiling
    let init = handle_mcp_request(
        &brain,
        CallerAccess::fail_closed_remote(),
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .unwrap();
    assert_eq!(init["result"]["serverInfo"]["ceiling"], "remote");
    assert_eq!(
        init["result"]["serverInfo"]["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );

    // notifications/initialized yields no response
    assert!(
        handle_mcp_request(
            &brain,
            CallerAccess::fail_closed_remote(),
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        )
        .is_none()
    );

    // MEMORY_VERBS v1 roundtrip over MCP
    let rem = call(
        2,
        "remember",
        json!({ "entity_slug": "bob-example", "fact": "Builds standalone Rust binaries", "provenance": "mcp-test" }),
    );
    assert_eq!(rem["result"]["isError"], false);
    let rec = call(3, "recall", json!({ "query": "standalone Rust binaries" }));
    assert_eq!(rec["result"]["isError"], false);
    assert_ne!(
        rec["result"]["structuredContent"]["response"]["hits"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let ent = call(
        4,
        "entity",
        json!({ "source": "people", "slug": "bob-example" }),
    );
    assert_eq!(ent["result"]["isError"], false);
    assert_eq!(
        ent["result"]["structuredContent"]["memory_verbs_version"],
        1
    );
    let fgt = call(
        5,
        "forget",
        json!({ "entity_slug": "bob-example", "claim": "standalone Rust binaries" }),
    );
    assert_eq!(fgt["result"]["isError"], false);
    assert_eq!(fgt["result"]["structuredContent"]["withdrawn_count"], 1);

    // Explicit capability refusals (never silent fakes!)
    for (i, (tool, args)) in [
        ("search", json!({ "query": "rust", "match": "vector" })),
        ("get_page_versions", json!({ "slug": "bob-example" })),
        ("synthesize", json!({ "query": "rust" })),
        ("predicate_assertions", json!({})),
    ]
    .into_iter()
    .enumerate()
    {
        let r = call(10 + i as u64, tool, args);
        assert_eq!(r["result"]["isError"], true);
        assert_eq!(
            r["result"]["structuredContent"]["code"],
            "engine_capability_missing"
        );
    }

    // Remote purge and ceiling widening are strictly refused
    let purge_ref = call(
        20,
        "delete_page",
        json!({ "source": "people", "slug": "bob-example", "purge": true, "confirm_purge": true }),
    );
    assert_eq!(purge_ref["result"]["isError"], true);
    assert_eq!(
        purge_ref["result"]["structuredContent"]["code"],
        "permission_denied"
    );

    let widen_ref = call(21, "list_pages", json!({ "ceiling": "local" }));
    assert_eq!(widen_ref["result"]["isError"], true);
    assert_eq!(
        widen_ref["result"]["structuredContent"]["code"],
        "permission_denied"
    );
}

#[cfg(unix)]
#[test]
fn dual_serve_uds_forwarding_permissions_symlink_and_header_guards() {
    use std::os::unix::fs::PermissionsExt as _;
    use std::os::unix::net::UnixStream;
    struct ChildGuard(Option<std::process::Child>);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    let dir = tempdir().unwrap();
    let b = dir.path().to_str().unwrap();
    let sock_path = dir.path().join(OWNER_SOCK_FILE);

    // Spawn owner `gbrain-next serve`
    let mut owner = ChildGuard(Some(
        Command::new(bin())
            .args(["serve", "--brain", b])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn owner serve"),
    ));

    let deadline = Instant::now() + Duration::from_secs(5);
    while !sock_path.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(sock_path.exists(), "owner should bind .gbrain-owner.sock");
    let mode = fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "owner socket must be 0o600");

    // 1) Spawn SECOND `gbrain-next serve` pointing at the SAME brain — must auto-forward over UDS (including notification + requests)!
    let mut client = Command::new(bin())
        .args(["serve", "--brain", b])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn client serve");
    {
        let cin = client.stdin.as_mut().unwrap();
        writeln!(
            cin,
            "{}",
            json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .unwrap();
        writeln!(
            cin,
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"put_page","arguments":{"slug":"uds-doc","title":"UDS Doc","body":"# UDS\n\nForwarded through owner socket ok771."}}})
        )
        .unwrap();
        writeln!(
            cin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"query":"ok771"}}})
        )
        .unwrap();
        cin.flush().unwrap();
    }
    drop(client.stdin.take());
    let cout = client.wait_with_output().unwrap();
    assert!(
        cout.status.success(),
        "client stderr: {}",
        String::from_utf8_lossy(&cout.stderr)
    );
    let lines: Vec<Value> = String::from_utf8_lossy(&cout.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["result"]["isError"], false);
    assert_eq!(lines[1]["result"]["isError"], false);
    assert_ne!(
        lines[1]["result"]["structuredContent"]["response"]["hits"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // 2) Direct UDS protocol checks: binary_version mismatch & ceiling widening MUST be refused
    let mut stream = UnixStream::connect(&sock_path).unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut send_frame = |frame: Value| -> Value {
        writeln!(stream, "{frame}").unwrap();
        stream.flush().unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim()).unwrap()
    };

    let bad_ver = send_frame(json!({
        "binary_version": "9.9.9-mismatch",
        "ceiling": "remote",
        "rpc": {"jsonrpc":"2.0","id":10,"method":"ping"}
    }));
    assert_eq!(bad_ver["result"]["isError"], true);
    assert_eq!(
        bad_ver["result"]["structuredContent"]["code"],
        "rust_next_contract_mismatch"
    );

    let bad_ceil = send_frame(json!({
        "binary_version": env!("CARGO_PKG_VERSION"),
        "ceiling": "local",
        "rpc": {"jsonrpc":"2.0","id":11,"method":"ping"}
    }));
    assert_eq!(bad_ceil["result"]["isError"], true);
    assert_eq!(
        bad_ceil["result"]["structuredContent"]["code"],
        "permission_denied"
    );

    // Shut down owner cleanly
    if let Some(mut child) = owner.0.take() {
        drop(child.stdin.take());
        let _ = child.wait();
    }

    // 3) Symlink socket refusal
    let sym_dir = tempdir().unwrap();
    let target = sym_dir.path().join("other.sock");
    fs::write(&target, b"").unwrap();
    std::os::unix::fs::symlink(&target, sym_dir.path().join(OWNER_SOCK_FILE)).unwrap();
    let (code, sym_err, _) = run_cli_json(&[
        "serve",
        "--brain",
        sym_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(sym_err["code"], "permission_denied");
}

#[test]
fn bench_ledger_1k_passes_all_offline_gates() {
    let (code, ledger, stderr) = run_cli_json(&["bench", "ledger", "--tier", "1k", "--json"]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(ledger["spec_id"], "GBEV-316");
    assert_eq!(ledger["tier"], "1k");
    assert_eq!(ledger["paid_api_spend_usd"], 0.0);
    assert_eq!(
        ledger["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );
    assert_eq!(
        ledger["axis1_install_migration"]["pglite_migration_parity_100"],
        true
    );
    assert_eq!(
        ledger["axis1_install_migration"]["pglite_source_untouched"],
        true
    );
    assert_eq!(ledger["axis2_acid_invariants"]["all_controls_passed"], true);
    assert!(
        ledger["axis3_retrieval_quality"]["hit_at_1"]
            .as_f64()
            .unwrap()
            >= 0.95
    );
    assert!(
        ledger["axis3_retrieval_quality"]["recall_at_10"]
            .as_f64()
            .unwrap()
            >= 0.98
    );
    assert!(
        ledger["axis3_retrieval_quality"]["h4_long_doc_section_precision"]
            .as_f64()
            .unwrap()
            >= 0.98
    );
    #[cfg(not(debug_assertions))]
    {
        assert!(
            ledger["axis1_install_migration"]["cold_first_use_p95_ms"]
                .as_f64()
                .unwrap()
                <= 500.0
        );
        assert!(
            ledger["axis5_latency_ms"]["warm_bm25_search_p95_ms"]
                .as_f64()
                .unwrap()
                < 250.0
        );
        assert_eq!(ledger["all_gates_passed"], true, "ledger={ledger}");
    }
    assert!(Path::new(bin()).is_file());
}

#[test]
fn m0_standalone_commands_preserved_unchanged() {
    let (code, ver, _) = run_cli(&["--version"]);
    assert_eq!(code, 0);
    assert!(ver.contains("gbrain-next"));

    let (code, abi, _) = run_cli_json(&["abi-info", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(
        abi["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );

    // doctor without --brain and with clean HOME still routes to M0 standalone ABI doctor
    let fake_home = tempdir().unwrap();
    let out = Command::new(bin())
        .args(["doctor", "--json"])
        .env("HOME", fake_home.path())
        .env_remove("GBRAIN_NEXT_DIR")
        .output()
        .expect("doctor");
    assert!(out.status.success());
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        doc["abi"]["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );
}

#[test]
fn cli_unknown_flags_private_put_and_migration_guards() {
    let dir = tempdir().unwrap();
    let b = dir.path().to_str().unwrap();

    // Unknown CLI flag must exit 2 (invalid_params)
    let (code, err, _) = run_cli_json(&["list", "--bogus-flag", "--brain", b, "--json"]);
    assert_eq!(code, 2);
    assert_eq!(err["code"], "invalid_params");

    // put --private hides page from anonymous remote handle
    let (code, _, _) = run_cli_json(&[
        "put",
        "priv-cli-doc",
        "--brain",
        b,
        "--title",
        "Private CLI",
        "--body",
        "# Private\n\nSecret cli_priv_tok_88.",
        "--private",
        "--json",
    ]);
    assert_eq!(code, 0);
    let brain = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    assert_eq!(
        brain
            .remote_anonymous()
            .search(&SearchRequest::new("cli_priv_tok_88", 5))
            .unwrap()
            .hits
            .len(),
        0
    );

    // Migration guard 1: overlapping source and target directory is refused
    let overlap = tempdir().unwrap();
    fs::write(overlap.path().join("doc.md"), "# Doc\n\nOverlap test.").unwrap();
    let (code, ov_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        overlap.path().to_str().unwrap(),
        "--brain",
        overlap.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(ov_err["code"], "invalid_params");

    // Migration guard 2: Markdown dir containing .gbrain/access.yml is refused explicitly
    let acl_dir = tempdir().unwrap();
    let dst = tempdir().unwrap();
    fs::create_dir_all(acl_dir.path().join(".gbrain")).unwrap();
    fs::write(acl_dir.path().join(".gbrain/access.yml"), "rules: []\n").unwrap();
    fs::write(acl_dir.path().join("note.md"), "# Note\n\nRestricted.").unwrap();
    let (code, acl_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        acl_dir.path().to_str().unwrap(),
        "--brain",
        dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(acl_err["code"], "engine_capability_missing");
    assert_eq!(acl_err["reason"], "folder_acl_migration");

    // Migration guard 3: orphan top-level link & unknown policy keys refused
    let bad_mig = tempdir().unwrap();
    fs::write(
        bad_mig.path().join("export.json"),
        json!({
            "pages": [{"slug": "a", "title": "A", "body": "# A"}],
            "links": [{"from_slug": "missing", "to_slug": "a"}]
        })
        .to_string(),
    )
    .unwrap();
    let (code, orph_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        bad_mig.path().to_str().unwrap(),
        "--brain",
        dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(orph_err["code"], "invalid_params");

    let bad_pol = tempdir().unwrap();
    fs::write(
        bad_pol.path().join("export.json"),
        json!({
            "pages": [{"slug": "a", "title": "A", "body": "# A", "policy": {"unknown_acl_flag": true}}]
        })
        .to_string(),
    )
    .unwrap();
    let (code, pol_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        bad_pol.path().to_str().unwrap(),
        "--brain",
        dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(pol_err["code"], "invalid_params");
}

#[test]
fn mcp_stdio_invalid_frame_recovery_and_strict_argument_validation() {
    let dir = tempdir().unwrap();
    let mut child = Command::new(bin())
        .args(["serve", "--brain", dir.path().to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn serve");
    {
        let stdin = child.stdin.as_mut().unwrap();
        // Invalid UTF-8 line followed by malformed JSON followed by valid ping + invalid section_id
        stdin.write_all(b"\xff\xfe\nnot-json\n").unwrap();
        writeln!(stdin, "{}", json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_page","arguments":{"slug":"missing","section_id":"bad"}}})
        )
        .unwrap();
        stdin.flush().unwrap();
    }
    drop(child.stdin.take());
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let resps: Vec<Value> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(resps.len(), 4);
    assert_eq!(resps[0]["error"]["code"], -32700);
    assert_eq!(resps[1]["error"]["code"], -32700);
    assert_eq!(resps[2]["id"], 1);
    assert!(resps[2]["result"].is_object());
    assert_eq!(resps[3]["result"]["isError"], true);
    assert_eq!(
        resps[3]["result"]["structuredContent"]["code"],
        "invalid_params"
    );
}
