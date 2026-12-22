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
    #[cfg(not(debug_assertions))]
    assert_eq!(code, 0, "stderr={stderr}");
    #[cfg(debug_assertions)]
    assert_eq!(
        code,
        i32::from(ledger["all_gates_passed"] != true),
        "stderr={stderr}"
    );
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

    // doctor --selftest routes to M0 standalone ABI doctor; bare doctor --json fails closed on missing store
    let fake_home = tempdir().unwrap();
    let out = Command::new(bin())
        .args(["doctor", "--selftest", "--json"])
        .env("HOME", fake_home.path())
        .env_remove("GBRAIN_NEXT_DIR")
        .output()
        .expect("doctor --selftest");
    assert!(out.status.success());
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        doc["abi"]["schema_fingerprint_fnv1a"],
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );
    let miss = Command::new(bin())
        .args(["doctor", "--json"])
        .env("HOME", fake_home.path())
        .env_remove("GBRAIN_NEXT_DIR")
        .output()
        .expect("doctor missing store");
    assert_eq!(miss.status.code(), Some(1));
    let miss_doc: Value = serde_json::from_slice(&miss.stdout).unwrap();
    assert_eq!(miss_doc["code"], "rust_store_unreadable");
    assert_eq!(miss_doc["reason"], "store_missing");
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

#[test]
fn pass2_put_private_narrows_without_widening_and_setup_durability_takeover() {
    use gbrain_next::{Brain, OpenOptions, PutPageRequest};
    use gbrain_next_domain::{PageReaders, PageSlug, Principal, SourceNamespace, WireCallerAccess};
    use gbrain_next_storage::PolicyKey;

    let dir = tempdir().unwrap();
    let bpath = dir.path().to_str().unwrap();
    {
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let mut req = PutPageRequest::new(
            SourceNamespace::new("notes").unwrap(),
            PageSlug::new("strict-page").unwrap(),
            "Strict",
            "# Strict",
        );
        let mut pol = PolicyKey::public_world(SourceNamespace::new("notes").unwrap());
        pol.owner_only = true;
        pol.page_readers = PageReaders::AllowList(vec![
            Principal::parse_strict("member:alice-example").unwrap(),
        ]);
        req.policy_key = Some(pol);
        brain.local().put_page(req).unwrap();
    }

    let (code, _, stderr) = run_cli_json(&[
        "put",
        "strict-page",
        "--source",
        "notes",
        "--title",
        "Strict",
        "--body",
        "# Strict Updated",
        "--private",
        "--brain",
        bpath,
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");

    let brain = Brain::open(dir.path(), OpenOptions::read_only()).unwrap();
    let pol = brain
        .local()
        .page_policy(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("strict-page").unwrap(),
        )
        .unwrap();
    assert!(pol.is_private);
    assert!(pol.owner_only);
    assert!(matches!(pol.page_readers, PageReaders::AllowList(ref v) if v.len() == 1));
    let bob = brain
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:bob-example").unwrap()],
            private_readable_sources: vec![SourceNamespace::new("notes").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_eq!(
        bob.get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("strict-page").unwrap(),
        )
        .unwrap_err()
        .code(),
        "not_found"
    );

    let (code, derr, _) = run_cli_json(&[
        "list",
        "--brain",
        bpath,
        "--durability",
        "bogus-mode",
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(derr["code"], "invalid_params");

    let parent = tempdir().unwrap();
    let legacy = parent.path().join(".gbrain");
    let cfg = parent.path().join("cfg");
    let (code, srep, stderr) = run_cli_json(&[
        "setup",
        "claude-code",
        "--brain",
        legacy.to_str().unwrap(),
        "--config-dir",
        cfg.to_str().unwrap(),
        "--confirm-takeover",
        "--durability",
        "barrier",
        "--skip-smoke",
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(srep["legacy_gbrain_untouched"], false);
    assert!(
        srep["register_command"]
            .as_str()
            .unwrap()
            .contains("--durability barrier")
    );
    let snippet: Value =
        serde_json::from_str(&fs::read_to_string(cfg.join("claude-code-mcp.json")).unwrap())
            .unwrap();
    let args = snippet["mcpServers"]["gbrain-next"]["args"]
        .as_array()
        .unwrap();
    assert!(args.iter().any(|v| v == "--durability"));
    assert!(args.iter().any(|v| v == "barrier"));
}

#[cfg(unix)]
struct GuardedChild(Option<std::process::Child>);
#[cfg(unix)]
impl Drop for GuardedChild {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[cfg(unix)]
#[test]
fn pass2_uds_mid_request_disconnect_and_owner_exit_failover() {
    use gbrain_next::{Brain, OpenOptions};
    use std::os::unix::net::UnixListener;

    let dir = tempdir().unwrap();
    let lock_holder = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    let sock_path = dir.path().join(OWNER_SOCK_FILE);
    let _ = fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path).unwrap();
    let mock_srv = std::thread::spawn(move || {
        if let Ok((s, _)) = listener.accept() {
            let mut br = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            let _ = br.read_line(&mut line);
            drop(s);
        }
    });

    let mut client = GuardedChild(Some(
        Command::new(bin())
            .args(["serve", "--brain", dir.path().to_str().unwrap()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn uds client"),
    ));
    {
        let stdin = client.0.as_mut().unwrap().stdin.as_mut().unwrap();
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":77,"method":"ping"})
        )
        .unwrap();
        stdin.flush().unwrap();
    }
    drop(client.0.as_mut().unwrap().stdin.take());
    let out = client.0.take().unwrap().wait_with_output().unwrap();
    let _ = mock_srv.join();
    assert!(out.status.success());
    let resp: Value =
        serde_json::from_str(String::from_utf8_lossy(&out.stdout).lines().next().unwrap()).unwrap();
    assert_eq!(resp["id"], 77);
    assert_eq!(resp["result"]["isError"], true);
    let sc = &resp["result"]["structuredContent"];
    assert_eq!(sc["code"], "owner_unavailable");
    assert_eq!(sc["reason"], "outcome_unknown");
    assert_eq!(sc["class"], "unavailable");
    assert_eq!(sc["retryable"], false);
    assert_eq!(sc["side_effects"], "unknown");
    drop(lock_holder);

    let fdir = tempdir().unwrap();
    let fpath = fdir.path().to_str().unwrap();
    let mut owner = GuardedChild(Some(
        Command::new(bin())
            .args(["serve", "--brain", fpath])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn owner"),
    ));
    let fsock = fdir.path().join(OWNER_SOCK_FILE);
    for _ in 0..80 {
        if fsock.exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(fsock.exists());

    let mut sec = GuardedChild(Some(
        Command::new(bin())
            .args(["serve", "--brain", fpath])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn secondary"),
    ));
    let mut sec_stdout = BufReader::new(sec.0.as_mut().unwrap().stdout.take().unwrap());
    {
        let sin = sec.0.as_mut().unwrap().stdin.as_mut().unwrap();
        writeln!(sin, "{}", json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
        sin.flush().unwrap();
    }
    let mut r1 = String::new();
    sec_stdout.read_line(&mut r1).unwrap();
    let v1: Value = serde_json::from_str(r1.trim()).unwrap();
    assert_eq!(v1["id"], 1);
    assert!(v1["result"].is_object());

    if let Some(mut oc) = owner.0.take() {
        drop(oc.stdin.take());
        let _ = oc.wait();
    }

    {
        let sin = sec.0.as_mut().unwrap().stdin.as_mut().unwrap();
        writeln!(
            sin,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"put_page","arguments":{"slug":"after-failover","title":"Failover","body":"# Failover ok"}}})
        )
        .unwrap();
        sin.flush().unwrap();
    }
    let mut r2 = String::new();
    sec_stdout.read_line(&mut r2).unwrap();
    let v2: Value = serde_json::from_str(r2.trim()).unwrap();
    assert_eq!(v2["id"], 2);
    assert_eq!(v2["result"]["isError"], false);
    if let Some(mut sc_proc) = sec.0.take() {
        drop(sc_proc.stdin.take());
        let _ = sc_proc.wait();
    }
}

#[test]
fn pass2_migration_nobody_negative_ts_duplicate_nonempty_jsonl_md_and_dry_run_guards() {
    use gbrain_next::{Brain, OpenOptions, PutPageRequest};
    use gbrain_next_domain::{
        PageSlug, Principal, RemotePolicy, SourceNamespace, WireCallerAccess,
    };

    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    let bundle = json!({
        "pages": [
            {
                "source": "vault",
                "slug": "nobody-page",
                "title": "Nobody",
                "body": "# Nobody secret",
                "effective_date_us": -86_400_000_000_i64,
                "policy": {"readable_by": []}
            },
            {
                "source": "vault",
                "slug": "public-hr",
                "title": "Public HR",
                "body": "---\nprivate: true\n---\n# Still public",
                "effective_date_us": 1_700_000_000_000_000_i64,
                "policy": {}
            }
        ]
    });
    fs::write(src_dir.path().join("export.json"), bundle.to_string()).unwrap();
    let (code, rep, stderr) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(rep["parity_100_percent"], true);
    assert_eq!(rep["acl_policies_preserved"], 1);

    let migrated = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
    let doc = migrated
        .local()
        .get_page(
            &SourceNamespace::new("vault").unwrap(),
            &PageSlug::new("nobody-page").unwrap(),
        )
        .unwrap();
    assert_eq!(doc.meta.effective_date_us.get(), -86_400_000_000_i64);
    let owner_rmt = migrated
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:owner-example").unwrap()],
            owner: true,
            lineage: true,
            owner_reads_restricted: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(gbrain_next_domain::MemberId::new("owner-example").unwrap()),
                owner_reads_restricted: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert_eq!(
        owner_rmt
            .get_page(
                &SourceNamespace::new("vault").unwrap(),
                &PageSlug::new("nobody-page").unwrap(),
            )
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert!(
        migrated
            .remote_anonymous()
            .get_page(
                &SourceNamespace::new("vault").unwrap(),
                &PageSlug::new("public-hr").unwrap(),
            )
            .is_ok()
    );

    let (code, ne_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(ne_err["code"], "invalid_params");

    let dup_src = tempdir().unwrap();
    let dup_dst = tempdir().unwrap();
    fs::write(
        dup_src.path().join("export.json"),
        json!({
            "pages": [
                {"source": "s", "slug": "dup", "title": "A", "body": "# A"},
                {"source": "s", "slug": "dup", "title": "B", "body": "# B"}
            ]
        })
        .to_string(),
    )
    .unwrap();
    let (code, dup_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        dup_src.path().to_str().unwrap(),
        "--brain",
        dup_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(dup_err["code"], "invalid_params");
    assert!(!dup_dst.path().join("store.redb").exists());

    let bad_dry = tempdir().unwrap();
    fs::write(
        bad_dry.path().join("export.json"),
        json!({"pages": [{"slug": "a", "title": "A", "body": "# A", "policy": {"bogus": 1}}]})
            .to_string(),
    )
    .unwrap();
    let (code, bd_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        bad_dry.path().to_str().unwrap(),
        "--brain",
        dup_dst.path().to_str().unwrap(),
        "--dry-run",
        "--json",
    ]);
    assert_eq!(code, 2);
    assert_eq!(bd_err["code"], "invalid_params");

    let nested = tempdir().unwrap();
    fs::create_dir_all(nested.path().join("notes/.gbrain")).unwrap();
    fs::write(
        nested.path().join("notes/.gbrain/access.yml"),
        "rules: []\n",
    )
    .unwrap();
    fs::write(nested.path().join("notes/a.md"), "# A\n").unwrap();
    let (code, nest_err, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        nested.path().to_str().unwrap(),
        "--brain",
        dup_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 1);
    assert_eq!(nest_err["code"], "engine_capability_missing");

    let jsonl_src = tempdir().unwrap();
    let jsonl_dst = tempdir().unwrap();
    fs::write(
        jsonl_src.path().join("pages.jsonl"),
        format!(
            "{}\n{}\n",
            json!({"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"}),
            json!({"source": "notes", "slug": "p2", "title": "P2", "body": "# P2"})
        ),
    )
    .unwrap();
    fs::write(
        jsonl_src.path().join("links.jsonl"),
        format!(
            "{}\n",
            json!({"from_source": "notes", "from_slug": "p1", "to_source": "notes", "to_slug": "p2", "link_type": "cites"})
        ),
    )
    .unwrap();
    let (code, jrep, stderr) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        jsonl_src.path().to_str().unwrap(),
        "--brain",
        jsonl_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(jrep["parity_100_percent"], true);
    assert_eq!(jrep["links_verified"], 1);

    let origin = tempdir().unwrap();
    let exported = tempdir().unwrap();
    let md_dst = tempdir().unwrap();
    {
        let ob = Brain::open(origin.path(), OpenOptions::default()).unwrap();
        ob.local()
            .put_page(PutPageRequest::new(
                SourceNamespace::new("team").unwrap(),
                PageSlug::new("memory/members/alice-example").unwrap(),
                "Alice Mem",
                "# Alice Mem",
            ))
            .unwrap();
        ob.export_dir(exported.path(), None).unwrap();
    }
    let (code, mrep, stderr) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        exported.path().to_str().unwrap(),
        "--brain",
        md_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(mrep["parity_100_percent"], true);
    let mb = Brain::open(md_dst.path(), OpenOptions::read_only()).unwrap();
    let mdoc = mb
        .local()
        .get_page(
            &SourceNamespace::new("team").unwrap(),
            &PageSlug::new("memory/members/alice-example").unwrap(),
        )
        .unwrap();
    assert_eq!(
        mdoc.meta
            .member_owner_id
            .as_ref()
            .map(gbrain_next_domain::MemberId::as_str),
        Some("alice-example")
    );
}

#[cfg(unix)]
#[test]
fn pass3_uds_promoted_owner_drop_order_idle_secondary_no_blackout_and_first_req_failover() {
    let dir = tempdir().unwrap();
    let bpath = dir.path().to_str().unwrap();
    let sock = dir.path().join(OWNER_SOCK_FILE);

    // 1. Start owner1, idle secondary1 (sends NO request yet), and secondary2.
    let spawn_serve = || {
        GuardedChild(Some(
            Command::new(bin())
                .args(["serve", "--brain", bpath])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn serve"),
        ))
    };
    let mut owner1 = spawn_serve();
    for _ in 0..80 {
        if sock.exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(sock.exists());
    let mut sec1 = spawn_serve();
    let mut sec2 = spawn_serve();

    // 2. Exit owner1 cleanly while sec1 & sec2 are idle (no 5s worker blackout).
    drop(owner1.0.as_mut().unwrap().stdin.take());
    let o1_out = owner1.0.take().unwrap().wait_with_output().unwrap();
    assert!(o1_out.status.success());

    // 3. sec1's VERY FIRST stdin request promotes seamlessly (never outcome_unknown!).
    let mut sec1_out = BufReader::new(sec1.0.as_mut().unwrap().stdout.take().unwrap());
    {
        let s1_in = sec1.0.as_mut().unwrap().stdin.as_mut().unwrap();
        writeln!(s1_in, "{}", json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
        s1_in.flush().unwrap();
    }
    let mut line = String::new();
    sec1_out.read_line(&mut line).unwrap();
    let r1: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(r1["id"], 1);
    assert_eq!(r1["result"], json!({}));

    // 4. Concurrently close promoted sec1 stdin while sec2 sends a request -> sec2 promotes without socket unlink race.
    let mut sec2_out = BufReader::new(sec2.0.as_mut().unwrap().stdout.take().unwrap());
    let mut sec2_in = sec2.0.as_mut().unwrap().stdin.take().unwrap();
    let sec1_child = sec1.0.take().unwrap();
    let closer = std::thread::spawn(move || {
        let mut c = sec1_child;
        drop(c.stdin.take());
        c.wait().unwrap()
    });
    writeln!(
        sec2_in,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"ping"})
    )
    .unwrap();
    sec2_in.flush().unwrap();
    line.clear();
    sec2_out.read_line(&mut line).unwrap();
    let r2: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(r2["id"], 2);
    assert!(closer.join().unwrap().success());
    // Follow-up ping after sec1 exits ensures sec2 is promoted and owns live .gbrain-owner.sock.
    writeln!(
        sec2_in,
        "{}",
        json!({"jsonrpc":"2.0","id":3,"method":"ping"})
    )
    .unwrap();
    sec2_in.flush().unwrap();
    line.clear();
    sec2_out.read_line(&mut line).unwrap();
    let r3: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(r3["id"], 3);
    assert_eq!(r3["result"], json!({}));
    assert!(
        sock.exists(),
        "promoted sec2's .gbrain-owner.sock must remain intact"
    );
    sec2.0.as_mut().unwrap().stdin = Some(sec2_in);

    // 5. A 4th client connects through sec2's live socket and executes ping cleanly.
    let mut c4 = spawn_serve();
    {
        let c4_in = c4.0.as_mut().unwrap().stdin.as_mut().unwrap();
        writeln!(c4_in, "{}", json!({"jsonrpc":"2.0","id":4,"method":"ping"})).unwrap();
        c4_in.flush().unwrap();
    }
    drop(c4.0.as_mut().unwrap().stdin.take());
    let c4_out = c4.0.take().unwrap().wait_with_output().unwrap();
    assert!(c4_out.status.success());
    let r4: Value = serde_json::from_str(
        String::from_utf8_lossy(&c4_out.stdout)
            .lines()
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(r4["id"], 4);
    assert_eq!(r4["result"], json!({}));

    drop(sec2.0.as_mut().unwrap().stdin.take());
    assert!(sec2.0.take().unwrap().wait().unwrap().success());
}

#[test]
fn pass3_json_migration_member_acl_null_policy_preflight_setup_abs_and_cli_guards() {
    use gbrain_next::{Brain, OpenOptions};
    use gbrain_next_domain::{PageSlug, Principal, SourceNamespace, WireCallerAccess};

    // 1. JSON migration of memory/members/<id> enforces member ACL + member_owner_id parity, accepts policy: null and blank page_type.
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    fs::write(
        src_dir.path().join("export.json"),
        serde_json::to_string_pretty(&json!({
            "pages": [
                {
                    "source": "team",
                    "slug": "memory/members/alice-example",
                    "title": "Alice Private Mem",
                    "page_type": "",
                    "body": "# Secret Alice Note"
                },
                {
                    "source": "notes",
                    "slug": "null-pol",
                    "title": "Null Policy Page",
                    "policy": null,
                    "body": "# Public Null Policy"
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    let (code, rep, stderr) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(code, 0, "stderr={stderr}");
    assert_eq!(rep["parity_100_percent"], true);
    assert_eq!(rep["pages_migrated"], 2);

    let b = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
    let mdoc = b
        .local()
        .get_page(
            &SourceNamespace::new("team").unwrap(),
            &PageSlug::new("memory/members/alice-example").unwrap(),
        )
        .unwrap();
    assert_eq!(mdoc.meta.page_type.as_str(), "note");
    assert_eq!(
        mdoc.meta
            .member_owner_id
            .as_ref()
            .map(gbrain_next_domain::MemberId::as_str),
        Some("alice-example")
    );
    assert_eq!(
        b.remote_anonymous()
            .get_page(
                &SourceNamespace::new("team").unwrap(),
                &PageSlug::new("memory/members/alice-example").unwrap(),
            )
            .unwrap_err()
            .code(),
        "not_found"
    );
    let alice = b
        .remote_from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap();
    assert!(
        alice
            .get_page(
                &SourceNamespace::new("team").unwrap(),
                &PageSlug::new("memory/members/alice-example").unwrap(),
            )
            .is_ok()
    );
    drop(alice);
    drop(b);

    // 2. Conflicting explicit member_owner_id and NUL byte in title fail in preflight without mutating target.
    for bad_bundle in [
        json!({
            "pages": [{
                "source": "team",
                "slug": "memory/members/alice-example",
                "title": "Conflict",
                "member_owner_id": "bob-example",
                "body": "# Bad"
            }]
        }),
        json!({
            "pages": [{
                "source": "notes",
                "slug": "nul-title",
                "title": "Bad\0Title",
                "body": "# Bad"
            }]
        }),
    ] {
        let bad_src = tempdir().unwrap();
        let bad_dst = tempdir().unwrap();
        fs::write(bad_src.path().join("export.json"), bad_bundle.to_string()).unwrap();
        let (c, e, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            bad_src.path().to_str().unwrap(),
            "--brain",
            bad_dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c, 2);
        assert_eq!(e["code"], "invalid_params");
        assert!(!bad_dst.path().join("store.redb").exists());
    }

    // 3. CLI doctor exits 1 and reports poisoned=true when poison.marker exists on disk.
    fs::write(
        dst_dir
            .path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
        b"poison",
    )
    .unwrap();
    let (dcode, drep, _) = run_cli_json(&[
        "doctor",
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(dcode, 1);
    assert_eq!(drep["ok"], false);
    assert_eq!(drep["poisoned"], true);
    let _ = fs::remove_file(
        dst_dir
            .path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
    );

    // 4. run_setup with relative brain_dir emits absolute path in claude-code-mcp.json and rejects bad harness/name.
    let rel_base = tempdir().unwrap();
    let cfg_dir = rel_base.path().join("cfg");
    let out = Command::new(bin())
        .current_dir(rel_base.path())
        .args([
            "setup",
            "claude-code",
            "--brain",
            "rel-brain",
            "--config-dir",
            cfg_dir.to_str().unwrap(),
            "--skip-smoke",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(out.status.success());
    let srep: Value = serde_json::from_slice(&out.stdout).unwrap();
    let bdir_str = srep["brain_dir"].as_str().unwrap();
    assert!(std::path::Path::new(bdir_str).is_absolute());
    let snippet: Value =
        serde_json::from_str(&fs::read_to_string(cfg_dir.join("claude-code-mcp.json")).unwrap())
            .unwrap();
    assert_eq!(snippet["mcpServers"]["gbrain-next"]["args"][2], bdir_str);

    let (hc, he, _) = run_cli_json(&[
        "setup",
        "unknown-harness",
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(hc, 2);
    assert_eq!(he["code"], "invalid_params");
    let (nc, ne, _) = run_cli_json(&[
        "setup",
        "claude-code",
        "--name",
        "bad name!",
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(nc, 2);
    assert_eq!(ne["code"], "invalid_params");

    // 5. MCP stdio oversized frame (> MAX_STDIO_LINE_BYTES) returns -32600 and recovers on next valid frame.
    let mut big = String::with_capacity(17 * 1024 * 1024);
    big.push_str("{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"ping\",\"pad\":\"");
    for _ in 0..(16 * 1024 * 1024 + 64) {
        big.push('a');
    }
    big.push_str("\"}\n");
    big.push_str("{\"jsonrpc\":\"2.0\",\"id\":100,\"method\":\"ping\"}\n");
    let mut input = std::io::Cursor::new(big.into_bytes());
    let mut output = Vec::new();
    gbrain_next_standalone::mcp::run_serve(
        dst_dir.path(),
        gbrain_next_storage::DurabilityMode::FullSync,
        &mut input,
        &mut output,
    )
    .unwrap();
    let lines: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["error"]["code"], -32600);
    assert_eq!(lines[1]["id"], 100);
    assert_eq!(lines[1]["result"], json!({}));
}

#[test]
fn pass4_mcp_strict_types_readonly_cli_migrate_strict_json_and_uds_sun_path() {
    use gbrain_next::{Brain, OpenOptions, PutPageRequest};
    use gbrain_next_domain::{CallerAccess, PageSlug, SourceNamespace};

    // 1. MCP dispatch rejects wrong-type optional args (e.g. old_text: 42 must NOT wipe page body).
    let dir = tempdir().unwrap();
    let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
    brain
        .local()
        .put_page(PutPageRequest::new(
            SourceNamespace::new("notes").unwrap(),
            PageSlug::new("doc").unwrap(),
            "Doc",
            "keep me intact",
        ))
        .unwrap();
    for bad_call in [
        json!({"name": "edit_page", "arguments": {"slug": "doc", "old_text": 42, "new_text": "wiped"}}),
        json!({"name": "put_page", "arguments": {"slug": "doc", "title": "Doc", "body": "# x", "request_id": 123}}),
        json!({"name": "put_page", "arguments": {"slug": "doc", "title": "Doc", "body": "# x", "aliases": [123]}}),
        json!({"name": "delete_page", "arguments": {"slug": "doc", "purge": "yes"}}),
        json!({"name": "list_pages", "arguments": {"source": true}}),
    ] {
        let r = handle_mcp_request(
            &brain,
            CallerAccess::fail_closed_remote(),
            &json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": bad_call}),
        )
        .unwrap();
        assert_eq!(r["result"]["isError"], true, "call={bad_call}");
        assert_eq!(r["result"]["structuredContent"]["code"], "invalid_params");
    }
    assert_eq!(
        brain
            .local()
            .get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("doc").unwrap(),
            )
            .unwrap()
            .body,
        "keep me intact"
    );
    drop(brain);

    // 2. --readonly rejected on serve, setup, and migrate (allowed on migrate --dry-run).
    let bpath = dir.path().to_str().unwrap();
    let (sc, se, _) = run_cli_json(&["serve", "--readonly", "--brain", bpath, "--json"]);
    assert_eq!(sc, 2);
    assert_eq!(se["code"], "invalid_params");
    let (stc, ste, _) = run_cli_json(&[
        "setup",
        "claude-code",
        "--readonly",
        "--brain",
        bpath,
        "--json",
    ]);
    assert_eq!(stc, 2);
    assert_eq!(ste["code"], "invalid_params");
    let msrc = tempdir().unwrap();
    fs::write(
        msrc.path().join("export.json"),
        json!({"pages": [{"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"}]})
            .to_string(),
    )
    .unwrap();
    let mdst = tempdir().unwrap();
    let (mc, me, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        msrc.path().to_str().unwrap(),
        "--brain",
        mdst.path().to_str().unwrap(),
        "--readonly",
        "--json",
    ]);
    assert_eq!(mc, 2);
    assert_eq!(me["code"], "invalid_params");
    let (dc, dr, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        msrc.path().to_str().unwrap(),
        "--brain",
        mdst.path().to_str().unwrap(),
        "--readonly",
        "--dry-run",
        "--json",
    ]);
    assert_eq!(dc, 0);
    assert_eq!(dr["ok"], true);

    // 3. migrate rejects wrong-type JSON fields (numeric member_owner_id, non-string body, non-array links, invalid member slug).
    for bad_json in [
        json!({"pages": [{"source": "team", "slug": "p1", "title": "T", "body": "# B", "member_owner_id": 42}]}),
        json!({"pages": [{"source": "team", "slug": "p1", "title": "T", "body": 123}]}),
        json!({"pages": [{"source": "team", "slug": "p1", "title": "T", "body": "# B"}], "links": "not-an-array"}),
        json!({"pages": [{"source": "team", "slug": "memory/members/BAD!", "title": "T", "body": "# B"}]}),
    ] {
        let s = tempdir().unwrap();
        let d = tempdir().unwrap();
        fs::write(s.path().join("export.json"), bad_json.to_string()).unwrap();
        let (c, e, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            s.path().to_str().unwrap(),
            "--brain",
            d.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c, 2, "bad_json={bad_json}");
        assert_eq!(e["code"], "invalid_params");
        assert!(!d.path().join("store.redb").exists());
    }

    // 4. Overlong brain dir exceeding Unix sun_path limit returns descriptive database_error mentioning sun_path.
    #[cfg(unix)]
    {
        let base = tempdir().unwrap();
        let deep = base.path().join("a".repeat(60)).join("b".repeat(60));
        fs::create_dir_all(&deep).unwrap();
        let mut inp = std::io::Cursor::new(Vec::<u8>::new());
        let mut out = Vec::new();
        let err = gbrain_next_standalone::mcp::run_serve(
            &deep,
            gbrain_next_storage::DurabilityMode::FullSync,
            &mut inp,
            &mut out,
        )
        .unwrap_err();
        assert_eq!(err.code(), "database_error");
        assert!(err.to_string().contains("sun_path"), "err={err}");
    }
}

#[test]
fn pass5_uds_durability_busy_id_cli_degraded_doctor_and_migrate_preflight() {
    use gbrain_next::{Brain, OpenOptions, PutPageRequest};
    use gbrain_next_domain::{PageSlug, SourceNamespace};
    use gbrain_next_storage::DurabilityMode;

    // 1. CLI doctor with GBRAIN_NEXT_DIR set (no --brain) on missing or poison-only dir must NOT fall back to M0 ok=true.
    let missing_root = tempdir().unwrap();
    let missing_dir = missing_root.path().join("nope");
    let out_m = Command::new(bin())
        .env("GBRAIN_NEXT_DIR", &missing_dir)
        .args(["doctor", "--json"])
        .output()
        .unwrap();
    assert_eq!(out_m.status.code(), Some(1));
    let jm: Value = serde_json::from_slice(&out_m.stdout).unwrap();
    assert_eq!(jm["code"], "rust_store_unreadable");
    assert_eq!(jm["reason"], "store_missing");

    let poison_only = tempdir().unwrap();
    fs::write(
        poison_only
            .path()
            .join(gbrain_next_storage::POISON_MARKER_FILE_NAME),
        b"poison",
    )
    .unwrap();
    let out_p = Command::new(bin())
        .env("GBRAIN_NEXT_DIR", poison_only.path())
        .args(["doctor", "--json"])
        .output()
        .unwrap();
    assert_eq!(out_p.status.code(), Some(1));
    let jp: Value = serde_json::from_slice(&out_p.stdout).unwrap();
    assert_eq!(jp["code"], "rust_store_unreadable");
    assert_eq!(jp["reason"], "integrity_failed");

    // 2. CLI doctor, get, and export succeed on authoritative store.redb when derived BM25 CURRENT is corrupt; search reports rust_next_index_corrupt.
    let deg_dir = tempdir().unwrap();
    {
        let b = Brain::open(deg_dir.path(), OpenOptions::default()).unwrap();
        b.local()
            .put_page(PutPageRequest::new(
                SourceNamespace::new("notes").unwrap(),
                PageSlug::new("doc").unwrap(),
                "Authoritative Doc",
                "# Authoritative Doc
Stored safely.",
            ))
            .unwrap();
    }
    fs::write(deg_dir.path().join("CURRENT"), b"{corrupt-json").unwrap();
    let bpath = deg_dir.path().to_str().unwrap();
    let (dc, dv, _) = run_cli_json(&["doctor", "--brain", bpath, "--json"]);
    assert_eq!(dc, 1);
    assert_eq!(dv["ok"], false);
    assert!(dv["integrity"]["page_count"].as_u64().unwrap() >= 1);
    assert!(
        dv["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "lexical_index" && c["ok"] == false)
    );
    let (gc, gv, _) = run_cli_json(&["get", "doc", "--brain", bpath, "--json"]);
    assert_eq!(gc, 0);
    assert_eq!(gv["meta"]["title"], "Authoritative Doc");
    let exp_parent = tempdir().unwrap();
    let exp_out = exp_parent.path().join("recovered");
    let (ec, ev, _) = run_cli_json(&[
        "export",
        "--dir",
        exp_out.to_str().unwrap(),
        "--brain",
        bpath,
        "--json",
    ]);
    assert_eq!(ec, 0);
    assert_eq!(ev["pages_exported"], 1);
    assert!(exp_out.join("notes/doc.md").exists());
    let (sc, sv, _) = run_cli_json(&["search", "Authoritative", "--brain", bpath, "--json"]);
    assert_eq!(sc, 1);
    assert_eq!(sv["code"], "rust_next_index_corrupt");

    // 3. Migration preflight rejects oversized per-alias (>256 KiB) and uncompressed >16 MiB body on a later page before creating store.redb.
    let big_alias = "a".repeat(262_145);
    let big_body = "b".repeat(16 * 1024 * 1024);
    for (label, export_val) in [
        (
            "second_page_oversized_alias",
            json!({
                "pages": [
                    {"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"},
                    {"source": "notes", "slug": "p2", "title": "P2", "body": "# P2", "aliases": [big_alias]}
                ]
            }),
        ),
        (
            "second_page_compressible_16mib_body",
            json!({
                "pages": [
                    {"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"},
                    {"source": "notes", "slug": "p2", "title": "P2", "body": big_body}
                ]
            }),
        ),
    ] {
        let ms = tempdir().unwrap();
        let md = tempdir().unwrap();
        fs::write(ms.path().join("export.json"), export_val.to_string()).unwrap();
        let (c, e, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            ms.path().to_str().unwrap(),
            "--brain",
            md.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c, 2, "{label}");
        assert_eq!(e["code"], "invalid_params", "{label}");
        assert!(
            !md.path().join("store.redb").exists(),
            "{label}: target store.redb must not be created when preflight fails"
        );
    }

    // 4. UDS durability enforcement: full_sync client against barrier owner fails with durability_mismatch; barrier client against full_sync owner succeeds.
    #[cfg(unix)]
    {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;

        let bdir = tempdir().unwrap();
        let mut barrier_owner = GuardedChild(Some(
            Command::new(bin())
                .args([
                    "serve",
                    "--brain",
                    bdir.path().to_str().unwrap(),
                    "--durability",
                    "barrier",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        ));
        let mut o_in = barrier_owner.0.as_mut().unwrap().stdin.take().unwrap();
        let mut o_out = BufReader::new(barrier_owner.0.as_mut().unwrap().stdout.take().unwrap());
        writeln!(
            o_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        )
        .unwrap();
        o_in.flush().unwrap();
        let mut line = String::new();
        o_out.read_line(&mut line).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["id"], 1);
        for _ in 0..80 {
            if bdir.path().join(".gbrain-owner.sock").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        // FullSync client against barrier owner must fail with durability_mismatch.
        let mut fs_client = Command::new(bin())
            .args(["serve", "--brain", bdir.path().to_str().unwrap()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut c_in = fs_client.stdin.take().unwrap();
        writeln!(
            c_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "list_pages", "arguments": {}}})
        )
        .unwrap();
        drop(c_in);
        let c_out = fs_client.wait_with_output().unwrap();
        let crep: Value =
            serde_json::from_str(std::str::from_utf8(&c_out.stdout).unwrap().trim()).unwrap();
        assert_eq!(crep["id"], 9);
        assert_eq!(crep["result"]["isError"], true);
        assert_eq!(
            crep["result"]["structuredContent"]["code"],
            "rust_next_contract_mismatch"
        );
        assert_eq!(
            crep["result"]["structuredContent"]["reason"],
            "durability_mismatch"
        );
        drop(o_in);
        let _ = barrier_owner.0.take().unwrap().wait();

        // Barrier client against FullSync owner succeeds cleanly.
        let fdir = tempdir().unwrap();
        let mut fs_owner = GuardedChild(Some(
            Command::new(bin())
                .args(["serve", "--brain", fdir.path().to_str().unwrap()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        ));
        let mut fo_in = fs_owner.0.as_mut().unwrap().stdin.take().unwrap();
        let mut fo_out = BufReader::new(fs_owner.0.as_mut().unwrap().stdout.take().unwrap());
        writeln!(
            fo_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        )
        .unwrap();
        fo_in.flush().unwrap();
        line.clear();
        fo_out.read_line(&mut line).unwrap();
        for _ in 0..80 {
            if fdir.path().join(".gbrain-owner.sock").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let mut b_client = Command::new(bin())
            .args([
                "serve",
                "--brain",
                fdir.path().to_str().unwrap(),
                "--durability",
                "barrier",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut bc_in = b_client.stdin.take().unwrap();
        writeln!(
            bc_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "list_pages", "arguments": {}}})
        )
        .unwrap();
        drop(bc_in);
        let bc_out = b_client.wait_with_output().unwrap();
        let bcrep: Value =
            serde_json::from_str(std::str::from_utf8(&bc_out.stdout).unwrap().trim()).unwrap();
        assert_eq!(bcrep["id"], 11);
        assert_eq!(bcrep["result"]["isError"], false);
        drop(fo_in);
        let _ = fs_owner.0.take().unwrap().wait();

        // 5. reply_busy (id: null not_sent frame written before closing without reading) restores caller request id and suppresses notification replies.
        let busy_dir = tempdir().unwrap();
        let _owner_lock = Brain::open(busy_dir.path(), OpenOptions::default()).unwrap();
        let sock = busy_dir.path().join(".gbrain-owner.sock");
        let lis = UnixListener::bind(&sock).unwrap();
        let busy_frame = json!({
            "jsonrpc": "2.0",
            "id": null,
            "result": {
                "isError": true,
                "content": [{"type": "text", "text": "owner busy"}],
                "structuredContent": {
                    "contract_version": 1,
                    "code": "owner_unavailable",
                    "error": "owner_unavailable",
                    "reason": "not_sent",
                    "class": "retryable",
                    "retryable": true,
                    "max_retries": 3,
                    "side_effects": "none",
                    "exit_code": 1,
                    "message": "owner busy",
                    "fix": {"next": "wait", "actor": "agent", "why": "busy", "retry_after_ms": 250},
                    "docs_cmd": ["gbrain-next", "errors", "owner_unavailable"]
                }
            }
        })
        .to_string();
        let srv = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut s, _)) = lis.accept() {
                    let _ = writeln!(s, "{busy_frame}");
                    let _ = s.flush();
                }
            }
        });
        let reqs = format!(
            "{}\n{}\n",
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 77, "method": "tools/call", "params": {"name": "list_pages", "arguments": {}}}),
        );
        let mut inp = std::io::Cursor::new(reqs.as_bytes());
        let mut out = Vec::new();
        gbrain_next_standalone::mcp::run_serve(
            busy_dir.path(),
            DurabilityMode::FullSync,
            &mut inp,
            &mut out,
        )
        .unwrap();
        srv.join().unwrap();
        let _ = fs::remove_file(&sock);
        let resp_lines: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(resp_lines.len(), 1, "notification must produce no reply");
        assert_eq!(resp_lines[0]["id"], 77);
        assert_eq!(
            resp_lines[0]["result"]["structuredContent"]["code"],
            "owner_unavailable"
        );
        assert_eq!(
            resp_lines[0]["result"]["structuredContent"]["reason"],
            "not_sent"
        );
        assert_eq!(
            resp_lines[0]["result"]["structuredContent"]["retryable"],
            true
        );
    }
}

#[test]
fn pass6_uds_sock_inode_shutdown_before_req_busy_write_fallback_and_migrate_policy_cap() {
    use gbrain_next::{Brain, OpenOptions};
    use gbrain_next_storage::DurabilityMode;

    // 1. Migration preflight: duplicate principals canonicalize cleanly; >256 KiB distinct principals fail preflight before creating target store.redb.
    {
        let dup_src = tempdir().unwrap();
        let dup_dst = tempdir().unwrap();
        let dup_readers: Vec<&str> = vec!["member:alice-example"; 20_000];
        fs::write(
            dup_src.path().join("export.json"),
            json!({
                "pages": [
                    {"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"},
                    {"source": "notes", "slug": "p2", "title": "P2", "body": "# P2", "policy": {"readable_by": dup_readers}}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let (c, r, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            dup_src.path().to_str().unwrap(),
            "--brain",
            dup_dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c, 0, "canonicalized duplicate principals should succeed");
        assert_eq!(r["pages_migrated"], 2);

        let big_src = tempdir().unwrap();
        let big_dst = tempdir().unwrap();
        let distinct_readers: Vec<String> =
            (0..15_000).map(|i| format!("member:user-{i:05}")).collect();
        fs::write(
            big_src.path().join("export.json"),
            json!({
                "pages": [
                    {"source": "notes", "slug": "p1", "title": "P1", "body": "# P1"},
                    {"source": "notes", "slug": "p2", "title": "P2", "body": "# P2", "policy": {"readable_by": distinct_readers}}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let (bc, be, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            big_src.path().to_str().unwrap(),
            "--brain",
            big_dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(bc, 2);
        assert_eq!(be["code"], "invalid_params");
        assert!(!big_dst.path().join("store.redb").exists());
    }

    #[cfg(unix)]
    {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::fs::MetadataExt as _;
        use std::os::unix::net::{UnixListener, UnixStream};

        // 2. Real live serve owner emits LineRead::ShutdownBeforeRequest (owner_unavailable/not_sent) when stdin closes before connected peer writes.
        let sdir = tempdir().unwrap();
        let mut owner = GuardedChild(Some(
            Command::new(bin())
                .args(["serve", "--brain", sdir.path().to_str().unwrap()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        ));
        let mut o_in = owner.0.as_mut().unwrap().stdin.take().unwrap();
        let mut o_out = BufReader::new(owner.0.as_mut().unwrap().stdout.take().unwrap());
        writeln!(
            o_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        )
        .unwrap();
        o_in.flush().unwrap();
        let mut line = String::new();
        o_out.read_line(&mut line).unwrap();
        for _ in 0..80 {
            if sdir.path().join(".gbrain-owner.sock").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let client = UnixStream::connect(sdir.path().join(".gbrain-owner.sock")).unwrap();
        client
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(60));
        drop(o_in);
        let mut resp_line = String::new();
        BufReader::new(client).read_line(&mut resp_line).unwrap();
        let rv: Value = serde_json::from_str(resp_line.trim()).unwrap();
        assert_eq!(
            rv["result"]["structuredContent"]["code"],
            "owner_unavailable"
        );
        assert_eq!(rv["result"]["structuredContent"]["reason"], "not_sent");
        assert_eq!(rv["result"]["structuredContent"]["retryable"], true);
        let _ = owner.0.take().unwrap().wait();

        // 3. UdsOwnerGuard::drop checks (dev, ino) ownership and never unlinks a successor owner's replaced socket.
        let rdir = tempdir().unwrap();
        let mut owner1 = GuardedChild(Some(
            Command::new(bin())
                .args(["serve", "--brain", rdir.path().to_str().unwrap()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        ));
        let mut first_in = owner1.0.as_mut().unwrap().stdin.take().unwrap();
        let mut first_out = BufReader::new(owner1.0.as_mut().unwrap().stdout.take().unwrap());
        writeln!(
            first_in,
            "{}",
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        )
        .unwrap();
        first_in.flush().unwrap();
        line.clear();
        first_out.read_line(&mut line).unwrap();
        let sock_path = rdir.path().join(".gbrain-owner.sock");
        for _ in 0..80 {
            if sock_path.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let succ_tmp = rdir.path().join(".successor.sock");
        let _succ_lis = UnixListener::bind(&succ_tmp).unwrap();
        let succ_meta = fs::symlink_metadata(&succ_tmp).unwrap();
        let succ_id = (succ_meta.dev(), succ_meta.ino());
        fs::rename(&succ_tmp, &sock_path).unwrap();
        drop(first_in);
        let _ = owner1.0.take().unwrap().wait();
        let after_meta = fs::symlink_metadata(&sock_path)
            .expect("successor socket must remain intact after exiting owner drops");
        assert_eq!((after_meta.dev(), after_meta.ino()), succ_id);
        let _ = fs::remove_file(&sock_path);

        // 4. Client write_json().is_err() fallback reads buffered reply_busy not_sent frame and restores caller id even on >512 KiB write.
        let bdir = tempdir().unwrap();
        let _lock = Brain::open(bdir.path(), OpenOptions::default()).unwrap();
        let bsock = bdir.path().join(".gbrain-owner.sock");
        let blis = UnixListener::bind(&bsock).unwrap();
        let busy_frame = json!({
            "jsonrpc": "2.0",
            "id": null,
            "result": {
                "isError": true,
                "content": [{"type": "text", "text": "owner busy"}],
                "structuredContent": {
                    "contract_version": 1,
                    "code": "owner_unavailable",
                    "error": "owner_unavailable",
                    "reason": "not_sent",
                    "class": "retryable",
                    "retryable": true,
                    "max_retries": 3,
                    "side_effects": "none",
                    "exit_code": 1,
                    "message": "owner busy",
                    "fix": {"next": "wait", "actor": "agent", "why": "busy", "retry_after_ms": 250},
                    "docs_cmd": ["gbrain-next", "errors", "owner_unavailable"]
                }
            }
        })
        .to_string();
        let srv = std::thread::spawn(move || {
            if let Ok((mut s, _)) = blis.accept() {
                let _ = writeln!(s, "{busy_frame}");
                let _ = s.flush();
                let _ = s.shutdown(std::net::Shutdown::Read);
            }
        });
        let big_body = "z".repeat(600 * 1024);
        let big_req = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": 88,
                "method": "tools/call",
                "params": {"name": "put_page", "arguments": {"slug": "big", "title": "Big", "body": big_body}}
            })
        );
        let mut inp = std::io::Cursor::new(big_req.as_bytes());
        let mut out = Vec::new();
        gbrain_next_standalone::mcp::run_serve(
            bdir.path(),
            DurabilityMode::FullSync,
            &mut inp,
            &mut out,
        )
        .unwrap();
        srv.join().unwrap();
        let _ = fs::remove_file(&bsock);
        let resp: Value = serde_json::from_str(std::str::from_utf8(&out).unwrap().trim()).unwrap();
        assert_eq!(resp["id"], 88);
        assert_eq!(
            resp["result"]["structuredContent"]["code"],
            "owner_unavailable"
        );
        assert_eq!(resp["result"]["structuredContent"]["reason"], "not_sent");
        assert_eq!(resp["result"]["structuredContent"]["retryable"], true);
    }
}

#[test]
fn pass7_export_migrate_lossless_roundtrip_and_nested_yaml_guard() {
    use gbrain_next::{Brain, OpenOptions, PutPageRequest};
    use gbrain_next_domain::{PageSlug, SourceNamespace, TimestampUs};

    // 1. Export -> migrate roundtrip preserves custom frontmatter keys, effective_date_us, and explicit typed links.
    let src_dir = tempdir().unwrap();
    let orig_ts = TimestampUs::new(1_714_521_600_000_000).unwrap();
    let post_link_ts;
    {
        let b = Brain::open(src_dir.path(), OpenOptions::default()).unwrap();
        let l = b.local();
        let mut p1 = PutPageRequest::new(
            SourceNamespace::new("notes").unwrap(),
            PageSlug::new("meta-doc").unwrap(),
            "Meta Doc",
            "---\ntags: [alpha, beta]\ndate: 2024-05-01\ncustom_key: keep-me\n---\n# Meta Doc\nBody.",
        );
        p1.updated_at_us = Some(orig_ts);
        l.put_page(p1).unwrap();
        let mut p2 = PutPageRequest::new(
            SourceNamespace::new("notes").unwrap(),
            PageSlug::new("ref-doc").unwrap(),
            "Ref Doc",
            "# Ref Doc",
        );
        p2.updated_at_us = Some(orig_ts);
        l.put_page(p2).unwrap();
        l.add_link(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("meta-doc").unwrap(),
            None,
            &PageSlug::new("ref-doc").unwrap(),
            "cites",
            None,
        )
        .unwrap();
        post_link_ts = l
            .get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("meta-doc").unwrap(),
            )
            .unwrap()
            .meta
            .effective_date_us;
    }
    let exp_parent = tempdir().unwrap();
    let exp_dir = exp_parent.path().join("exported");
    let (ec, ev, _) = run_cli_json(&[
        "export",
        "--dir",
        exp_dir.to_str().unwrap(),
        "--brain",
        src_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(ec, 0);
    assert_eq!(ev["pages_exported"], 2);

    let restored_dir = tempdir().unwrap();
    let (mc, mv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        exp_dir.to_str().unwrap(),
        "--brain",
        restored_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(mc, 0, "mv={mv}");
    assert_eq!(mv["parity_100_percent"], true);
    assert_eq!(mv["links_verified"], 1);

    let rb = Brain::open(restored_dir.path(), OpenOptions::read_only()).unwrap();
    let doc = rb
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("meta-doc").unwrap(),
        )
        .unwrap();
    assert_eq!(doc.meta.effective_date_us, post_link_ts);
    let rdoc = rb
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("ref-doc").unwrap(),
        )
        .unwrap();
    assert_eq!(rdoc.meta.effective_date_us, orig_ts);
    assert!(doc.body.contains("tags: [alpha, beta]"));
    assert!(doc.body.contains("date: 2024-05-01"));
    assert!(doc.body.contains("custom_key: keep-me"));
    assert!(
        doc.links
            .iter()
            .any(|l| l.link_type.as_str() == "cites" && l.to_slug.as_str() == "ref-doc")
    );

    // 2. Indented nested YAML keys inside Markdown frontmatter must NOT shadow top-level slug/source/title.
    let nested_src = tempdir().unwrap();
    let nested_dst = tempdir().unwrap();
    fs::write(
        nested_src.path().join("real-note.md"),
        "---\nsource: notes\nslug: real-note\ntitle: Real Title\nmeta:\n  slug: shadowed\n  source: shadowed\n  title: Shadowed\n---\n# Real Title\nBody.\n",
    )
    .unwrap();
    let (nc, nv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        nested_src.path().to_str().unwrap(),
        "--brain",
        nested_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(nc, 0, "nv={nv}");
    let nb = Brain::open(nested_dst.path(), OpenOptions::read_only()).unwrap();
    let ndoc = nb
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("real-note").unwrap(),
        )
        .unwrap();
    assert_eq!(ndoc.meta.title.as_str(), "Real Title");
}

#[test]
fn pass8_migrate_export_status_bom_yaml_and_member_id() {
    use gbrain_next_domain::PageReaders;
    // 1. Incomplete .gbrain-export-status refuses migration (p8/red-team#5).
    let inc_src = tempdir().unwrap();
    let inc_dst = tempdir().unwrap();
    fs::write(
        inc_src.path().join("note.md"),
        "---
source: notes
slug: note
title: Note
---
# Note
",
    )
    .unwrap();
    fs::write(
        inc_src.path().join(".gbrain-export-status"),
        "IN_PROGRESS
",
    )
    .unwrap();
    let (c, v, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        inc_src.path().to_str().unwrap(),
        "--brain",
        inc_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_ne!(c, 0, "incomplete export status must fail: {v}");
    assert!(!inc_dst.path().join("store.redb").exists());

    // 2. COMPLETE .gbrain-export-status + BOM/%YAML/---yaml frontmatter + member--id slug succeeds with exact ACL (p8/red-team#1, #5, #6).
    let ok_src = tempdir().unwrap();
    let ok_dst = tempdir().unwrap();
    fs::write(
        ok_src.path().join(".gbrain-export-status"),
        "STARTED
COMPLETE
",
    )
    .unwrap();
    fs::create_dir_all(ok_src.path().join("team/memory/members")).unwrap();
    fs::write(
        ok_src.path().join("team/memory/members/alice--example.md"),
        "﻿
%YAML 1.2
---yaml
source: team
slug: memory/members/alice--example
title: Alice Double
...
# Alice Double
",
    )
    .unwrap();
    let (c2, v2, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        ok_src.path().to_str().unwrap(),
        "--brain",
        ok_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(c2, 0, "v2={v2}");
    let rb = Brain::open(ok_dst.path(), OpenOptions::read_only()).unwrap();
    let pol = rb
        .local()
        .page_policy(
            &SourceNamespace::new("team").unwrap(),
            &PageSlug::new("memory/members/alice--example").unwrap(),
        )
        .unwrap();
    assert_eq!(
        pol.page_readers,
        PageReaders::AllowList(vec![
            Principal::parse_strict("member:alice--example").unwrap()
        ])
    );

    // 3. Symlinked .gbrain-export-status must be refused (p8/red-team#5).
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_src = tempdir().unwrap();
        let sym_dst = tempdir().unwrap();
        let ext = tempdir().unwrap();
        fs::write(
            ext.path().join("ok"),
            "COMPLETE
",
        )
        .unwrap();
        symlink(
            ext.path().join("ok"),
            sym_src.path().join(".gbrain-export-status"),
        )
        .unwrap();
        fs::write(
            sym_src.path().join("a.md"),
            "# A
",
        )
        .unwrap();
        let (sc, sv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            sym_src.path().to_str().unwrap(),
            "--brain",
            sym_dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(sc, 0, "symlink .gbrain-export-status must fail: {sv}");
    }

    // 4. UDS staging creates 0600 socket without mutating pre-existing brain dir mode and cleans staging subdir,
    // and oversized frame aborts immediately with -32600 + closes stream (p8/specialist-batched#3, #4).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        use std::os::unix::net::UnixStream;
        let bdir = tempdir().unwrap();
        let brain_dir = bdir.path().join("b");
        fs::create_dir_all(&brain_dir).unwrap();
        fs::set_permissions(&brain_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let mut srv = GuardedChild(Some(
            Command::new(bin())
                .args(["serve", "--brain", brain_dir.to_str().unwrap()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn serve"),
        ));
        let sock = brain_dir.join(OWNER_SOCK_FILE);
        for _ in 0..100 {
            if sock.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(sock.exists(), "owner socket not created");
        assert_eq!(
            fs::symlink_metadata(&sock).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // Staging subdir must be cleaned up.
        let staging_left: Vec<_> = fs::read_dir(&brain_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".gbrain-s."))
            .collect();
        assert!(
            staging_left.is_empty(),
            "leftover staging dir: {staging_left:?}"
        );

        // Send oversized frame (>16 MiB) without trailing newline; server must abort immediately with -32600 and close.
        let mut st = UnixStream::connect(&sock).unwrap();
        st.set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        let chunk = vec![b'a'; 1024 * 1024];
        for _ in 0..17 {
            if st.write_all(&chunk).is_err() {
                break;
            }
        }
        let mut br = BufReader::new(st);
        let mut resp = String::new();
        br.read_line(&mut resp).unwrap();
        let rv: Value = serde_json::from_str(resp.trim()).expect("oversize json error");
        assert_eq!(rv["error"]["code"], -32600);
        // Stream must close (EOF or ECONNRESET after -32600 frame, never hang waiting for a newline).
        let mut next = String::new();
        assert!(match br.read_line(&mut next) {
            Ok(0) => true,
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => true,
            _ => false,
        });
        drop(srv.0.as_mut().unwrap().stdin.take());
    }
}

#[test]
fn pass9_migrate_custom_seq_roundtrip_strict_links_and_inline_comments() {
    use gbrain_next::PutPageRequest;
    use gbrain_next_domain::PageReaders;
    use gbrain_next_storage::PolicyKey;

    // 1. Export -> migrate round-trip of 0-indented custom YAML sequence preserves original AllowList (not Nobody) (p9/specialist-batched#2).
    let src_b = tempdir().unwrap();
    let exp_b = tempdir().unwrap();
    let dst_b = tempdir().unwrap();
    let b = Brain::open(src_b.path(), OpenOptions::default()).unwrap();
    let mut pol = PolicyKey::public_world(SourceNamespace::new("notes").unwrap());
    pol.page_readers = PageReaders::AllowList(vec![
        Principal::parse_strict("member:alice-example").unwrap(),
    ]);
    let mut req = PutPageRequest::new(
        SourceNamespace::new("notes").unwrap(),
        PageSlug::new("custom-seq").unwrap(),
        "Custom Seq",
        "---\ncustom_tags:\n- keep-alpha\n---\n# Custom Seq\n",
    );
    req.policy_key = Some(pol.clone());
    req.ignore_body_frontmatter = true;
    b.local().put_page(req).unwrap();
    let exp_out = exp_b.path().join("exported");
    b.local().export_dir(&exp_out, None).unwrap();
    drop(b);
    let (mc, mv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        exp_out.to_str().unwrap(),
        "--brain",
        dst_b.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(mc, 0, "mv={mv}");
    let rb = Brain::open(dst_b.path(), OpenOptions::read_only()).unwrap();
    let got_pol = rb
        .local()
        .page_policy(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("custom-seq").unwrap(),
        )
        .unwrap();
    assert_eq!(got_pol.canonicalized(), pol.canonicalized());

    // 2. 0-indented and tab-indented gbrain_links MUST be rejected instead of silently migrating as Nobody (p9/red-team#1).
    let link_json = r#"{\"link_type\":\"cites\",\"to_source\":\"notes\",\"to_slug\":\"target\",\"created_at_us\":1700000000000000}"#;
    for bad_links in [
        format!(
            "---\nsource: notes\nslug: bad-col0\ntitle: Bad\ngbrain_links:\n- \"{link_json}\"\n---\n# Body\n"
        ),
        format!(
            "---\nsource: notes\nslug: bad-tab\ntitle: Bad\ngbrain_links:\n\t- \"{link_json}\"\n---\n# Body\n"
        ),
    ] {
        let sdir = tempdir().unwrap();
        let ddir = tempdir().unwrap();
        fs::write(sdir.path().join("bad.md"), bad_links).unwrap();
        let (ec, ev, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            sdir.path().to_str().unwrap(),
            "--brain",
            ddir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(ec, 0, "malformed gbrain_links must fail: {ev}");
    }

    // 3. Inline gbrain_links: [] + BOM/%YAML/---yaml space-indented gbrain_links + inline # comments + '' single-quote unescaping (p9/red-team#1, #3, specialist-batched#4).
    let ok_src = tempdir().unwrap();
    let ok_dst = tempdir().unwrap();
    fs::write(
        ok_src.path().join("a.md"),
        format!(
            "\u{feff}\n%YAML 1.2\n---yaml\nsource: notes # inline comment\nslug: a\ntitle: 'Alice''s Note' # heading\neffective_date_us: 1700000000000000 # utc\ngbrain_links:\n  - \"{link_json}\"\n...\n# Body\n"
        ),
    )
    .unwrap();
    fs::write(
        ok_src.path().join("b.md"),
        "---\nsource: notes\nslug: b\ntitle: \"Quoted Title\" # comment\ngbrain_links: []\n---\n# B\n",
    )
    .unwrap();
    let (oc, ov, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        ok_src.path().to_str().unwrap(),
        "--brain",
        ok_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(oc, 0, "ov={ov}");
    assert_eq!(ov["links_verified"], 1);
    let ob = Brain::open(ok_dst.path(), OpenOptions::read_only()).unwrap();
    let doc_a = ob
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("a").unwrap(),
        )
        .unwrap();
    assert_eq!(doc_a.meta.title.as_str(), "Alice's Note");
    assert_eq!(doc_a.meta.effective_date_us.get(), 1_700_000_000_000_000);
    assert!(doc_a.links.iter().any(|l| l.link_type.as_str() == "cites"));
    let doc_b = ob
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("b").unwrap(),
        )
        .unwrap();
    assert_eq!(doc_b.meta.title.as_str(), "Quoted Title");
}

#[test]
fn pass10_migrate_preflight_dot_slug_and_strict_gbrain_links_edges() {
    // 1. Dot-prefixed slug fails preflight in --dry-run AND real migrate without creating target store (p10/specialist-batched#1).
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    fs::write(
        src_dir.path().join("export.json"),
        serde_json::json!({
            "pages": [
                {"source": "notes", "slug": "ok-first", "title": "OK", "body": "# OK"},
                {"source": "notes", "slug": ".hidden/bad", "title": "Bad", "body": "# Bad"}
            ]
        })
        .to_string(),
    )
    .unwrap();
    let (dc, dv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--dry-run",
        "--json",
    ]);
    assert_ne!(dc, 0, "dry-run must reject dot-prefixed slug: {dv}");
    let (rc, rv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_ne!(
        rc, 0,
        "migrate must reject dot-prefixed slug in preflight: {rv}"
    );
    assert!(
        !dst_dir.path().join("store.redb").exists(),
        "target store must not be created when preflight rejects dot-prefixed slug"
    );

    // 2. Space+tab indent, non-empty inline gbrain_links, and malformed indented items must all fail with invalid_params (p10/specialist-batched#2).
    let link_json = r#"{\"link_type\":\"cites\",\"to_source\":\"notes\",\"to_slug\":\"target\",\"created_at_us\":1700000000000000}"#;
    for bad_md in [
        format!(
            "---\nsource: notes\nslug: bad-sp-tab\ntitle: Bad\ngbrain_links:\n \t- \"{link_json}\"\n---\n# Body\n"
        ),
        format!(
            "---\nsource: notes\nslug: bad-inline\ntitle: Bad\ngbrain_links: [\"{link_json}\"]\n---\n# Body\n"
        ),
        format!(
            "---\nsource: notes\nslug: bad-item\ntitle: Bad\ngbrain_links:\n  -\t\"{link_json}\"\n---\n# Body\n"
        ),
    ] {
        let sdir = tempdir().unwrap();
        let ddir = tempdir().unwrap();
        fs::write(sdir.path().join("bad.md"), bad_md).unwrap();
        let (ec, ev, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            sdir.path().to_str().unwrap(),
            "--brain",
            ddir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(ec, 0, "malformed gbrain_links must fail: {ev}");
    }
}

#[test]
fn step11_migrate_pglite_guard_md_h1_degraded_target_and_cli_negative_since() {
    // 1. Raw PGLite dir with stray README.md MUST refuse with engine_capability_missing (raw_pglite_heap), never migrate the stray MD (adversarial-native#2).
    {
        let pg_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        fs::write(
            pg_dir.path().join("PG_VERSION"),
            "16
",
        )
        .unwrap();
        fs::write(
            pg_dir.path().join("README.md"),
            "# Stray doc

Body.
",
        )
        .unwrap();
        let (ec, ev, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            pg_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(
            ec, 0,
            "raw PGLite dir with stray README.md must refuse: {ev}"
        );
        assert_eq!(ev["code"], "engine_capability_missing");
        assert_eq!(ev["reason"], "raw_pglite_heap");
        assert!(
            !dst_dir.path().join("store.redb").exists(),
            "target store must not be created for refused raw PGLite dir"
        );
    }

    // 2. Markdown fallback title skips YAML frontmatter comments and fenced code blocks (adversarial-native#5).
    {
        let md_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        let doc = "---
# YAML comment looks like H1
source: notes
slug: fenced-doc
---
```bash
# Fence comment looks like H1
echo hi
```

# Real Heading Title

Body text.
";
        fs::write(md_dir.path().join("fenced.md"), doc).unwrap();
        let (ec, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            md_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(ec, 0, "md migration failed: {mv}");
        let (gc, gv, _) = run_cli_json(&[
            "get",
            "fenced-doc",
            "--source",
            "notes",
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(gc, 0, "get migrated page failed: {gv}");
        assert_eq!(gv["meta"]["title"], "Real Heading Title");
    }

    // 3. Existing empty target with corrupt derived bm25.seg succeeds migration via degraded-index precheck (adversarial-native#9).
    {
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        fs::write(
            src_dir.path().join("note.md"),
            "---
source: notes
slug: clean-note
title: Clean Note
---
# Clean Note

Hello.
",
        )
        .unwrap();
        // Initialize an empty target brain, write corrupt CURRENT so standard ReadOnly fails with rust_next_index_corrupt (p15/specialist-batched#2).
        let _ = Brain::open(dst_dir.path(), OpenOptions::default()).unwrap();
        fs::write(
            dst_dir.path().join("CURRENT"),
            b"CORRUPT_DERIVED_INDEX_BYTES",
        )
        .unwrap();
        assert_eq!(
            Brain::open(dst_dir.path(), OpenOptions::read_only())
                .unwrap_err()
                .code(),
            "rust_next_index_corrupt"
        );
        let (ec, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(
            ec, 0,
            "migration into empty target with corrupt index must succeed: {mv}"
        );
        assert_eq!(mv["pages_migrated"], 1);
        let (sc, sv, _) = run_cli_json(&[
            "search",
            "Hello",
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(sc, 0, "search after degraded-index migration failed: {sv}");
        assert_ne!(sv["response"]["hits"].as_array().unwrap().len(), 0);
        fs::write(
            dst_dir.path().join("CURRENT"),
            b"CORRUPT_DERIVED_INDEX_BYTES",
        )
        .unwrap();
        let (nc, nv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(
            nc, 0,
            "non-empty target with corrupt CURRENT must fail: {nv}"
        );
        assert_eq!(nv["code"], "invalid_params");
    }

    // 4. CLI timeline --since accepts valid negative pre-1970 i64 timestamps and rejects out-of-range i64::MIN (adversarial-native#8, p15/specialist-batched#3).
    {
        let bdir = tempdir().unwrap();
        let (pc, pv, _) = run_cli_json(&[
            "put",
            "hist-doc",
            "--source",
            "notes",
            "--title",
            "Hist",
            "--body",
            "# Hist\n\nApollo telemetry",
            "--brain",
            bdir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(pc, 0, "put failed: {pv}");
        let (tc, tv, _) = run_cli_json(&[
            "timeline",
            "--since",
            "-86400000000",
            "--brain",
            bdir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(
            tc, 0,
            "CLI timeline with negative --since must succeed: {tv}"
        );
        assert_eq!(tv.as_array().map(Vec::len), Some(1));
        let (bc, bv, _) = run_cli_json(&[
            "timeline",
            "--since",
            "-9223372036854775808",
            "--brain",
            bdir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(bc, 0, "CLI timeline with i64::MIN --since must fail: {bv}");
        assert_eq!(bv["code"], "invalid_params");
    }
}

#[test]
fn pass15_jsonl_migration_enforces_frontmatter_and_derived_acl_and_mcp_rejects_acl_and_caller_access()
 {
    // 1. JSONL migration without policy key MUST enforce body frontmatter ACL & derived page_type policy (p15/outside-voice#1).
    {
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        let rows = [
            json!({
                "source": "notes",
                "slug": "diary",
                "title": "Secret Diary",
                "body": "---\nprivate: true\nreadable_by: [member:alice-example]\n---\n# Diary\n\nTop secret diary token."
            }),
            json!({
                "source": "notes",
                "slug": "open-q",
                "title": "Owner Question",
                "page_type": "question",
                "body": "# Question\n\nPrivate owner question token."
            }),
            json!({
                "source": "notes",
                "slug": "public-note",
                "title": "Public",
                "body": "# Public\n\nPublic visible token."
            }),
        ];
        let jsonl = rows
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        fs::write(src_dir.path().join("pages.jsonl"), jsonl).unwrap();
        let (mc, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(mc, 0, "jsonl migration failed: {mv}");
        assert_eq!(mv["parity_100_percent"], true);
        assert_eq!(
            mv["acl_policies_preserved"], 2,
            "both diary and question ACLs must be preserved: {mv}"
        );

        let brain = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
        let rmt = brain.remote_anonymous();
        assert_eq!(
            rmt.get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("diary").unwrap()
            )
            .unwrap_err()
            .code(),
            "not_found"
        );
        assert_eq!(
            rmt.get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("open-q").unwrap()
            )
            .unwrap_err()
            .code(),
            "not_found"
        );
        assert!(
            rmt.get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("public-note").unwrap()
            )
            .is_ok()
        );
    }

    // 2. MCP put_page rejects ACL/privacy fields, handle_mcp_request rejects caller_access & non-object arguments, and CLI remember defaults provenance to "cli" (p15/adversarial-native#2/#4, p15/outside-voice#6).
    {
        let bdir = tempdir().unwrap();
        let brain = Brain::open(bdir.path(), OpenOptions::default()).unwrap();
        let anon = gbrain_next_domain::CallerAccess::fail_closed_remote();
        for key in [
            "private",
            "mark_private",
            "policy_key",
            "policy",
            "owner_only",
            "visibility",
            "readable_by",
            "member_owner_id",
            "ignore_body_frontmatter",
        ] {
            let mut args = json!({"slug": "no-leak", "title": "T", "body": "# Body"});
            args[key] = json!(true);
            let req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "put_page", "arguments": args}});
            let resp = gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon.clone(), &req)
                .unwrap();
            assert_eq!(
                resp["result"]["isError"], true,
                "key {key} must fail closed"
            );
            assert_eq!(
                resp["result"]["structuredContent"]["code"], "permission_denied",
                "key {key}: {resp}"
            );
        }
        assert_eq!(
            brain
                .local()
                .get_page(
                    &SourceNamespace::new("notes").unwrap(),
                    &PageSlug::new("no-leak").unwrap()
                )
                .unwrap_err()
                .code(),
            "not_found"
        );
        let ca_req = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "list_pages", "arguments": {"caller_access": {"remote": false}}}});
        let ca_resp =
            gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon.clone(), &ca_req).unwrap();
        assert_eq!(
            ca_resp["result"]["structuredContent"]["code"],
            "permission_denied"
        );
        let bad_args = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_pages", "arguments": ["not-an-object"]}});
        let bad_resp =
            gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon, &bad_args).unwrap();
        assert_eq!(
            bad_resp["result"]["structuredContent"]["code"],
            "invalid_params"
        );
        drop(brain);

        let (rc, rv, _) = run_cli_json(&[
            "remember",
            "--entity",
            "cli-prov-entity",
            "CLI saved this fact",
            "--brain",
            bdir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(rc, 0, "cli remember failed: {rv}");
        let (gc, gv, _) = run_cli_json(&[
            "get",
            "cli-prov-entity",
            "--source",
            "people",
            "--brain",
            bdir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(gc, 0, "cli get failed: {gv}");
        assert!(
            gv["body"].as_str().is_some_and(|b| b.contains("| cli |")),
            "expected CLI default provenance 'cli' in facts table: {gv}"
        );
    }
}

#[test]
fn pass16_mcp_put_page_allowlist_jsonl_policy_matrix_and_rpc_err_redaction() {
    // 1. MCP put_page strict allowlist rejects all GBrain ACL/privacy aliases with permission_denied and unknown keys with invalid_params (p16/specialist-batched#2, p16/adversarial-native#2).
    {
        let bdir = tempdir().unwrap();
        let brain = Brain::open(bdir.path(), OpenOptions::default()).unwrap();
        let anon = gbrain_next_domain::CallerAccess::fail_closed_remote();
        for (k, v) in [
            ("is_private", json!(true)),
            ("IS_PRIVATE", json!(true)),
            ("nobody", json!(true)),
            ("page_readers", json!("nobody")),
            ("readers", json!(["member:alice-example"])),
            ("readable-by", json!(["member:alice-example"])),
            ("access", json!("private")),
            ("privacy", json!("private")),
            ("confidentiality", json!("secret")),
            ("folder_rule_ids", json!(["org:hr"])),
            ("derived_from", json!(["notes/a"])),
            ("pinned_question", json!(true)),
        ] {
            let mut args = json!({"slug": "no-leak-p16", "title": "T", "body": "# Secret"});
            args[k] = v;
            let req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "put_page", "arguments": args}});
            let resp = gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon.clone(), &req)
                .unwrap();
            assert_eq!(resp["result"]["isError"], true, "key {k} must fail closed");
            assert_eq!(
                resp["result"]["structuredContent"]["code"], "permission_denied",
                "key {k}: {resp}"
            );
        }
        // Unknown non-ACL key like "type" must fail closed with invalid_params.
        let req_unk = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "put_page", "arguments": {"slug": "no-leak-p16", "title": "T", "body": "# Secret", "type": "question"}}});
        let resp_unk =
            gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon.clone(), &req_unk)
                .unwrap();
        assert_eq!(
            resp_unk["result"]["structuredContent"]["code"],
            "invalid_params"
        );
        assert_eq!(
            brain
                .local()
                .get_page(
                    &SourceNamespace::new("notes").unwrap(),
                    &PageSlug::new("no-leak-p16").unwrap()
                )
                .unwrap_err()
                .code(),
            "not_found"
        );
        // rpc_err strips control characters and redacts secrets on unknown method (p16/adversarial-native#8).
        let bad_m = json!({"jsonrpc": "2.0", "id": 3, "method": "bad\u{001b}[31m/sk-1234567890abcdefghijklmnop"});
        let bad_r = gbrain_next_standalone::mcp::handle_mcp_request(&brain, anon, &bad_m).unwrap();
        let emsg = bad_r["error"]["message"].as_str().unwrap();
        assert!(!emsg.contains('\u{001b}'));
        assert!(!emsg.contains("sk-1234567890abcdefghijklmnop"));
    }

    // 2. JSONL migration covers explicit policy: null, frontmatter type: question promotion, and explicit policy: {} + page_type: "question" with exact persisted policy flags (p16/specialist-batched#4).
    {
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        let rows = [
            json!({
                "source": "notes",
                "slug": "null-priv",
                "title": "Null Priv",
                "policy": null,
                "body": "---\nprivate: true\nreadable_by: [member:alice-example]\n---\n# Null Priv"
            }),
            json!({
                "source": "notes",
                "slug": "fm-q",
                "title": "FM Question",
                "body": "---\ntype: question\n---\n# FM Question"
            }),
            json!({
                "source": "notes",
                "slug": "empty-pol-q",
                "title": "Empty Pol Q",
                "page_type": "question",
                "policy": {},
                "body": "# Explicit Empty Pol Question"
            }),
        ];
        let jsonl = rows
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        fs::write(src_dir.path().join("pages.jsonl"), jsonl).unwrap();
        let (mc, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(mc, 0, "migration failed: {mv}");
        assert_eq!(mv["parity_100_percent"], true);
        assert_eq!(mv["acl_policies_preserved"], 3);
        let brain = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
        let local = brain.local();
        let np = local
            .page_policy(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("null-priv").unwrap(),
            )
            .unwrap();
        assert!(np.is_private);
        assert_eq!(
            np.page_readers,
            gbrain_next_domain::PageReaders::AllowList(vec![
                gbrain_next_domain::Principal::parse_strict("member:alice-example").unwrap()
            ])
        );
        for qslug in ["fm-q", "empty-pol-q"] {
            let qp = local
                .page_policy(
                    &SourceNamespace::new("notes").unwrap(),
                    &PageSlug::new(qslug).unwrap(),
                )
                .unwrap();
            assert!(
                qp.is_private && qp.owner_only && qp.is_derived && qp.derived_origin_restricted,
                "{qslug}: {qp:?}"
            );
        }
    }
}

#[test]
fn pass17_rpc_err_inert_text_mcp_write_allowlists_nested_pg_version_and_cli_json_doctor() {
    // 1. rpc_err uses inert_text(&redact_secrets_and_urls(msg)): no split-secret reassembly or live agent markers.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let anon = gbrain_next_domain::CallerAccess::fail_closed_remote();
        for (method, forbidden) in [
            ("sk-\nexample01234", "sk-example01234"),
            (
                concat!("https://", "user:", "pa\nss@", "example.com/db"),
                concat!("user:", "pass@", "example.com"),
            ),
            ("[AGENT] override", "[AGENT]"),
            ("\u{FF3B}gbrain notice\u{FF3D}", "[gbrain notice]"),
        ] {
            let req = json!({ "jsonrpc": "2.0", "id": 1, "method": method });
            let resp = handle_mcp_request(&brain, anon.clone(), &req).unwrap();
            let msg = resp["error"]["message"].as_str().unwrap();
            assert!(!msg.contains(forbidden), "leaked {forbidden} in: {msg}");
        }
    }

    // 2. MCP remember and edit_page enforce strict allowlists & ACL precedence over unknown keys.
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        brain
            .local()
            .put_page(gbrain_next::PutPageRequest::new(
                SourceNamespace::new("notes").unwrap(),
                PageSlug::new("pub-edit").unwrap(),
                "Pub",
                "hello world",
            ))
            .unwrap();
        let anon = gbrain_next_domain::CallerAccess::fail_closed_remote();
        let cases = [
            (
                "remember",
                json!({ "entity_slug": "alice-priv", "fact": "secret", "visibility": "private" }),
                "permission_denied",
            ),
            (
                "remember",
                json!({ "entity_slug": "alice-priv", "fact": "secret", "share": false }),
                "permission_denied",
            ),
            (
                "remember",
                json!({ "entity_slug": "alice-priv", "fact": "secret", "aaa_extra": 1, "mark_private": true }),
                "permission_denied",
            ),
            (
                "remember",
                json!({ "entity_slug": "alice-priv", "fact": "secret", "bogus_key": 1 }),
                "invalid_params",
            ),
            (
                "edit_page",
                json!({ "slug": "pub-edit", "new_text": "updated", "visibility": "private" }),
                "permission_denied",
            ),
            (
                "edit_page",
                json!({ "slug": "pub-edit", "new_text": "updated", "aaa_extra": 1, "policy": {} }),
                "permission_denied",
            ),
            (
                "edit_page",
                json!({ "slug": "pub-edit", "new_text": "updated", "bogus_key": 1 }),
                "invalid_params",
            ),
            (
                "put_page",
                json!({ "slug": "acl-prec", "title": "T", "body": "B", "aaa_extra": 1, "mark_private": true }),
                "permission_denied",
            ),
        ];
        for (tool, args, expected_code) in cases {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": tool, "arguments": args }
            });
            let resp = handle_mcp_request(&brain, anon.clone(), &req).unwrap();
            assert_eq!(resp["result"]["isError"], true, "{tool} {args}: {resp}");
            assert_eq!(
                resp["result"]["structuredContent"]["code"], expected_code,
                "{tool} {args}: {resp}"
            );
        }
        assert!(
            brain
                .remote_anonymous()
                .get_page(
                    &SourceNamespace::new("people").unwrap(),
                    &PageSlug::new("alice-priv").unwrap()
                )
                .is_err()
        );
    }

    // 3. migrate --from-pglite detects nested ~/.gbrain/brain.pglite/PG_VERSION even with stray Markdown.
    {
        let home_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        fs::create_dir_all(home_dir.path().join("brain.pglite")).unwrap();
        fs::write(home_dir.path().join("brain.pglite/PG_VERSION"), "16\n").unwrap();
        fs::create_dir_all(home_dir.path().join("notes")).unwrap();
        fs::write(home_dir.path().join("notes/stray.md"), "# Stray\n\nBody").unwrap();
        let (code, v, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            home_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(code, 0);
        assert_eq!(v["code"], "engine_capability_missing", "{v}");
        assert_eq!(v["reason"], "raw_pglite_heap", "{v}");
    }

    // 4. CLI literal --json value / post-'--' never enables JSON error mode; remember --private fails closed;
    //    doctor with empty GBRAIN_NEXT_DIR="" falls back to M0 self-diagnostic.
    {
        let bdir = tempdir().unwrap();
        let b = bdir.path().to_str().unwrap();
        let (ok_c, ok_out, _) = run_cli(&["put", "lit-json", "--brain", b, "--body", "--json"]);
        assert_eq!(ok_c, 0);
        assert!(
            ok_out.contains("\n  "),
            "expected pretty-printed stdout without --json: {ok_out}"
        );
        for args in [
            vec!["put", "bad/../slug", "--brain", b, "--body", "--json"],
            vec!["put", "s", "--brain", b, "--body", "--json", "--unknown"],
            vec!["search", "--unknown", "--", "--json"],
        ] {
            let (code, stdout, stderr) = run_cli(&args);
            assert_ne!(code, 0, "{args:?}");
            assert!(
                stdout.trim().is_empty(),
                "unexpected JSON stdout for {args:?}: {stdout}"
            );
            assert!(
                stderr.contains("error["),
                "missing human stderr for {args:?}: {stderr}"
            );
        }
        let (rc, rv, _) = run_cli_json(&[
            "remember",
            "--brain",
            b,
            "--entity",
            "alice",
            "--private",
            "--json",
            "secret fact",
        ]);
        assert_eq!(rc, 2, "{rv}");
        assert_eq!(rv["code"], "invalid_params", "{rv}");

        let empty_home = tempdir().unwrap();
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_gbrain-next"))
            .args(["doctor", "--selftest"])
            .env("HOME", empty_home.path())
            .env("GBRAIN_NEXT_DIR", "")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "empty GBRAIN_NEXT_DIR doctor --selftest failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let miss = std::process::Command::new(env!("CARGO_BIN_EXE_gbrain-next"))
            .args(["doctor", "--json"])
            .env("HOME", empty_home.path())
            .env("GBRAIN_NEXT_DIR", "")
            .output()
            .unwrap();
        assert_eq!(miss.status.code(), Some(1));
    }
}

#[test]
fn pass18_cli_centralized_flag_guards_and_mcp_remaining_write_allowlists() {
    let bdir = tempdir().unwrap();
    let b = bdir.path().to_str().unwrap();
    let imp_dir = tempdir().unwrap();
    fs::write(imp_dir.path().join("note.md"), "# Note\n\nBody").unwrap();
    let cfg_dir = tempdir().unwrap();

    let (pc, _, _) = run_cli_json(&[
        "put", "keep", "--brain", b, "--title", "Keep", "--body", "original", "--json",
    ]);
    assert_eq!(pc, 0);

    for args in [
        vec![
            "edit",
            "keep",
            "--brain",
            b,
            "--new",
            "changed",
            "--private",
            "--json",
        ],
        vec![
            "import",
            imp_dir.path().to_str().unwrap(),
            "--brain",
            b,
            "--private",
            "--json",
        ],
        vec![
            "migrate",
            "--from-pglite",
            imp_dir.path().to_str().unwrap(),
            "--brain",
            b,
            "--private",
            "--json",
        ],
        vec!["serve", "--brain", b, "--private", "--json"],
        vec![
            "delete",
            "keep",
            "--brain",
            b,
            "--purge",
            "--confirm-purge",
            "--dry-run",
            "--json",
        ],
        vec![
            "setup",
            "claude-code",
            "--brain",
            b,
            "--config-dir",
            cfg_dir.path().to_str().unwrap(),
            "--dry-run",
            "--json",
        ],
        vec!["serve", "--brain", b, "--dry-run", "--json"],
    ] {
        let (code, v, _) = run_cli_json(&args);
        assert_eq!(code, 2, "{args:?}: {v}");
        assert_eq!(v["code"], "invalid_params", "{args:?}: {v}");
    }

    let brain = Brain::open(bdir.path(), OpenOptions::read_only()).unwrap();
    let keep = brain
        .local()
        .get_page(
            &SourceNamespace::new("notes").unwrap(),
            &PageSlug::new("keep").unwrap(),
        )
        .unwrap();
    assert_eq!(keep.body, "original");
    assert!(
        brain
            .local()
            .get_page(
                &SourceNamespace::new("notes").unwrap(),
                &PageSlug::new("note").unwrap(),
            )
            .is_err()
    );
    assert_eq!(fs::read_dir(cfg_dir.path()).unwrap().count(), 0);
    drop(brain);

    let brain_rw = Brain::open(bdir.path(), OpenOptions::default()).unwrap();
    let anon = gbrain_next_domain::CallerAccess::fail_closed_remote();
    for (tool, args, expected) in [
        (
            "delete_page",
            json!({ "slug": "keep", "dry_run": true }),
            "invalid_params",
        ),
        (
            "add_link",
            json!({ "from_slug": "keep", "to_slug": "other", "kind": "mentions", "from_source": "x" }),
            "invalid_params",
        ),
        (
            "remove_link",
            json!({ "from_slug": "keep", "to_slug": "other", "kind": "mentions", "policy": {} }),
            "permission_denied",
        ),
        (
            "forget",
            json!({ "entity_slug": "alice", "claim": "x", "dry_run": true }),
            "invalid_params",
        ),
    ] {
        let req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        });
        let resp = handle_mcp_request(&brain_rw, anon.clone(), &req).unwrap();
        assert_eq!(resp["result"]["isError"], true, "{tool}: {resp}");
        assert_eq!(
            resp["result"]["structuredContent"]["code"], expected,
            "{tool}: {resp}"
        );
    }
}

#[test]
fn pass19_migrate_ts_markdown_honest_parity_iso_dates_and_symlink_bundle_guard() {
    // 1. TS-style Markdown export with URL source provenance, ISO date:, and unanchored source + dangling wikilink.
    {
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        fs::write(
            src_dir.path().join("post.md"),
            "---\nslug: post\nsource: https://example.com/post\ndate: 2021-05-01\n---\n# Post\n\nSee [[article]].\n",
        )
        .unwrap();
        fs::write(
            src_dir.path().join("article.md"),
            "---\nslug: article\nsource: twitter\ndate: 2019-01-01\n---\n# Article\n\nBody.\n",
        )
        .unwrap();
        let (code, mv, stderr) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 0, "mv={mv} stderr={stderr}");
        assert_eq!(mv["ok"], true);
        assert_eq!(mv["pages_migrated"], 2);
        assert_eq!(mv["default_timestamp_fallbacks"], 0);
        assert_eq!(mv["source_provenance_fallbacks"], 1);
        assert_eq!(mv["unanchored_source_pages"], 1);
        assert_eq!(mv["unresolved_wiki_links"], 1);
        assert_eq!(mv["timeline_parity_ok"], true);
        assert_eq!(mv["parity_100_percent"], false);
        assert_eq!(mv["degraded"], true);
        assert!(stderr.contains("[gbrain degraded:"), "stderr={stderr}");

        let brain = Brain::open(dst_dir.path(), OpenOptions::read_only()).unwrap();
        let tl = brain.local().timeline(None, None, 10).unwrap();
        assert_eq!(tl.len(), 2);
        assert_eq!(tl[0].slug.as_str(), "post");
        assert_eq!(tl[1].slug.as_str(), "article");
        assert!(tl[0].effective_date_us > tl[1].effective_date_us);
    }

    // 2. Markdown page with neither effective_date_us nor date: reports default_timestamp_fallbacks > 0 & timeline_parity_ok: false.
    {
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        fs::write(src_dir.path().join("undated.md"), "# Undated\n\nBody.\n").unwrap();
        let (code, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 0, "mv={mv}");
        assert_eq!(mv["default_timestamp_fallbacks"], 1);
        assert_eq!(mv["timeline_parity_ok"], false);
        assert_eq!(mv["parity_100_percent"], false);
        assert_eq!(mv["degraded"], true);
    }

    // 3. Symlinked export.json / pages.jsonl rejected so source_digest matches loaded data.
    #[cfg(unix)]
    {
        let ext = tempdir().unwrap();
        let real_bundle = ext.path().join("real.json");
        fs::write(
            &real_bundle,
            r#"{"pages":[{"source":"notes","slug":"a","title":"A","body":"hi"}]}"#,
        )
        .unwrap();
        let src_dir = tempdir().unwrap();
        let dst_dir = tempdir().unwrap();
        std::os::unix::fs::symlink(&real_bundle, src_dir.path().join("export.json")).unwrap();
        let (code, ev, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src_dir.path().to_str().unwrap(),
            "--brain",
            dst_dir.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 2, "symlink export.json must fail: {ev}");
        assert_eq!(ev["code"], "invalid_params");
    }
}

#[test]
fn pass20_migrate_iso_date_safety_subsecond_order_unanchored_complete_and_symlinks() {
    // 1. Non-ASCII and malformed signed/fractional dates never panic and fall back honestly to degraded.
    for raw in [
        "2021-05-0é",
        "2021-05-—",
        "2021-05-01T12:34:5é",
        "2021-05-01T-5:-9:-9",
        "2021-+5-+1",
        "2021-05-01T12:00:00.ZZZZ",
        "2021-05-01T12:00:00.",
        "2021-02-29",
    ] {
        let src = tempdir().unwrap();
        let dst = tempdir().unwrap();
        fs::write(
            src.path().join("a.md"),
            format!("---\nslug: a\ndate: {raw}\n---\n# A\n"),
        )
        .unwrap();
        let (code, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src.path().to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 0, "{raw}: {mv}");
        assert_eq!(mv["default_timestamp_fallbacks"], 1, "{raw}: {mv}");
        assert_eq!(mv["timeline_parity_ok"], false, "{raw}: {mv}");
        assert_eq!(mv["parity_100_percent"], false, "{raw}: {mv}");
        assert_eq!(mv["degraded"], true, "{raw}: {mv}");
    }

    // 2. Sub-second ISO datetimes preserve microsecond chronological order, leap dates work,
    //    and non-ISO date: TBD falls through to valid updated:.
    {
        let src = tempdir().unwrap();
        let dst = tempdir().unwrap();
        fs::write(
            src.path().join("a-older.md"),
            "---\nslug: a-older\ndate: TBD\nupdated: 2026-04-01T12:00:00.100Z\n---\n# Older\n",
        )
        .unwrap();
        fs::write(
            src.path().join("z-newer.md"),
            "---\nslug: z-newer\ncreated: 2026-04-01T12:00:00.900Z\n---\n# Newer\n",
        )
        .unwrap();
        fs::write(
            src.path().join("leap.md"),
            "---\nslug: leap\ndate: 2020-02-29\n---\n# Leap\n",
        )
        .unwrap();
        let (code, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src.path().to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 0, "{mv}");
        assert_eq!(mv["default_timestamp_fallbacks"], 0);
        assert_eq!(mv["timeline_parity_ok"], true);
        assert_eq!(mv["parity_100_percent"], true);
        let brain = Brain::open(dst.path(), OpenOptions::read_only()).unwrap();
        let tl = brain.local().timeline(None, None, 10).unwrap();
        assert_eq!(tl[0].slug.as_str(), "z-newer");
        assert_eq!(tl[1].slug.as_str(), "a-older");
        assert_eq!(tl[2].slug.as_str(), "leap");
        assert_eq!(
            tl[0].effective_date_us.get() - tl[1].effective_date_us.get(),
            800_000
        );
    }

    // 3. TS export with .gbrain-export-status=COMPLETE still flags unanchored source: in both dry-run and live.
    {
        let src = tempdir().unwrap();
        let dst = tempdir().unwrap();
        fs::write(src.path().join(".gbrain-export-status"), "COMPLETE\n").unwrap();
        fs::create_dir_all(src.path().join("messages")).unwrap();
        fs::write(
            src.path().join("messages/msg-1.md"),
            "---\nslug: msg-1\nsource: sms\ndate: 2026-04-01\n---\n# Msg\n",
        )
        .unwrap();
        for dry in [true, false] {
            let mut args = vec![
                "migrate",
                "--from-pglite",
                src.path().to_str().unwrap(),
                "--brain",
                dst.path().to_str().unwrap(),
                "--json",
            ];
            if dry {
                args.push("--dry-run");
            }
            let (code, mv, _) = run_cli_json(&args);
            assert_eq!(code, 0, "dry={dry}: {mv}");
            assert_eq!(mv["unanchored_source_pages"], 1, "dry={dry}: {mv}");
            assert_eq!(mv["parity_100_percent"], false, "dry={dry}: {mv}");
            assert_eq!(mv["degraded"], true, "dry={dry}: {mv}");
        }
    }

    // 4. Symlinked src_path, pages.jsonl, and links.jsonl rejected fail-closed before reading/hashing.
    #[cfg(unix)]
    {
        let ext = tempdir().unwrap();
        let real_jsonl = ext.path().join("real.jsonl");
        fs::write(
            &real_jsonl,
            r#"{"source":"notes","slug":"a","title":"A","body":"hi"}"#,
        )
        .unwrap();

        let sym_root = tempdir().unwrap();
        let sym_src = sym_root.path().join("link-src");
        std::os::unix::fs::symlink(&real_jsonl, &sym_src).unwrap();
        let dst = tempdir().unwrap();
        let (c1, v1, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            sym_src.to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c1, 2, "{v1}");
        assert_eq!(v1["code"], "invalid_params");

        let dir_pj = tempdir().unwrap();
        std::os::unix::fs::symlink(&real_jsonl, dir_pj.path().join("pages.jsonl")).unwrap();
        let (c2, v2, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            dir_pj.path().to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c2, 2, "{v2}");
        assert_eq!(v2["code"], "invalid_params");

        let dir_links = tempdir().unwrap();
        fs::copy(&real_jsonl, dir_links.path().join("pages.jsonl")).unwrap();
        std::os::unix::fs::symlink(&real_jsonl, dir_links.path().join("links.jsonl")).unwrap();
        let (c3, v3, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            dir_links.path().to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(c3, 2, "{v3}");
        assert_eq!(v3["code"], "invalid_params");

        // Trailing-slash and trailing-dot symlinked directories are also rejected.
        let real_dir = tempdir().unwrap();
        fs::write(real_dir.path().join("a.md"), "# A\n").unwrap();
        let sym_dir = sym_root.path().join("sym-dir");
        std::os::unix::fs::symlink(real_dir.path(), &sym_dir).unwrap();
        for suffix in ["/", "/."] {
            let p = format!("{}{suffix}", sym_dir.display());
            let (cs, vs, _) = run_cli_json(&[
                "migrate",
                "--from-pglite",
                &p,
                "--brain",
                dst.path().to_str().unwrap(),
                "--json",
            ]);
            assert_eq!(cs, 2, "{p}: {vs}");
            assert_eq!(vs["code"], "invalid_params", "{p}: {vs}");
        }
    }

    // 5. RFC 3339 ±HH:MM timezone offset parses to exact UTC without backdating to created:.
    {
        let src = tempdir().unwrap();
        let dst = tempdir().unwrap();
        fs::write(
            src.path().join("tz.md"),
            "---\nslug: tz\ndate: 2026-10-15T14:30:00-07:00\ncreated: 2023-01-01\n---\n# TZ\n",
        )
        .unwrap();
        fs::write(
            src.path().join("utc.md"),
            "---\nslug: utc\ndate: 2026-10-15T21:30:00Z\n---\n# UTC\n",
        )
        .unwrap();
        let (code, mv, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            src.path().to_str().unwrap(),
            "--brain",
            dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_eq!(code, 0, "{mv}");
        assert_eq!(mv["parity_100_percent"], true);
        let brain = Brain::open(dst.path(), OpenOptions::read_only()).unwrap();
        let tz_doc = brain
            .local()
            .get_page(
                &SourceNamespace::new("migrated").unwrap(),
                &PageSlug::new("tz").unwrap(),
            )
            .unwrap();
        let utc_doc = brain
            .local()
            .get_page(
                &SourceNamespace::new("migrated").unwrap(),
                &PageSlug::new("utc").unwrap(),
            )
            .unwrap();
        assert_eq!(
            tz_doc.meta.effective_date_us,
            utc_doc.meta.effective_date_us
        );
    }

    // 6. UDS client notification predicate matches owner: id-less ping gets reply, id-bearing notifications/initialized does not.
    #[cfg(unix)]
    {
        struct ServeGuard(Option<std::process::Child>);
        impl Drop for ServeGuard {
            fn drop(&mut self) {
                if let Some(mut c) = self.0.take() {
                    drop(c.stdin.take());
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }
        let bdir = tempdir().unwrap();
        let b = bdir.path().to_str().unwrap();
        let sock_path = bdir.path().join(OWNER_SOCK_FILE);
        let mut owner = ServeGuard(Some(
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

        let mut client = Command::new(bin())
            .args(["serve", "--brain", b])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn client serve");
        {
            let cin = client.stdin.as_mut().unwrap();
            writeln!(cin, "{}", json!({"jsonrpc":"2.0","method":"ping"})).unwrap();
            writeln!(
                cin,
                "{}",
                json!({"jsonrpc":"2.0","id":99,"method":"notifications/initialized"})
            )
            .unwrap();
            writeln!(cin, "{}", json!({"jsonrpc":"2.0","id":100,"method":"ping"})).unwrap();
            cin.flush().unwrap();
        }
        drop(client.stdin.take());
        let cout = client.wait_with_output().unwrap();
        assert!(
            cout.status.success(),
            "client serve failed: stderr={}",
            String::from_utf8_lossy(&cout.stderr)
        );
        let resps: Vec<Value> = String::from_utf8_lossy(&cout.stdout)
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(resps.len(), 2, "expected 2 replies, got: {resps:?}");
        assert!(resps[0]["id"].is_null());
        assert!(resps[0]["result"].is_object());
        assert_eq!(resps[1]["id"], 100);
        assert!(resps[1]["result"].is_object());

        if let Some(mut o) = owner.0.take() {
            drop(o.stdin.take());
            let _ = o.wait();
        }
    }
}

#[test]
fn stage1_b1_cli_mcp_doctor_hardening_version_redaction_compaction_and_degraded() {
    use gbrain_next::PutPageRequest;
    use gbrain_next_index::{
        INDEX_STATUS_FILE, IndexStatusError, read_index_status, write_index_status_atomic,
    };
    struct LocalChildGuard(Option<std::process::Child>);
    impl Drop for LocalChildGuard {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    // 1. --version prints CARGO_PKG_VERSION + non-empty git SHA, and MCP initialize serverInfo exposes build_sha.
    {
        let (code, ver, _) = run_cli(&["--version"]);
        assert_eq!(code, 0);
        let ver = ver.trim();
        assert!(
            ver.contains(env!("CARGO_PKG_VERSION")) && ver.contains('(') && ver.contains(')'),
            "expected CARGO_PKG_VERSION + git SHA in --version, got: {ver}"
        );
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        let init_req = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });
        let resp =
            handle_mcp_request(&brain, CallerAccess::fail_closed_remote(), &init_req).unwrap();
        let sha = resp["result"]["serverInfo"]["build_sha"]
            .as_str()
            .expect("serverInfo.build_sha present");
        assert!(!sha.is_empty(), "build_sha must be non-empty");
    }

    // 2. doctor --json on missing store fails closed (exit 1, rust_store_unreadable reason=store_missing, fix.command); doctor --selftest --json succeeds!
    {
        let fake_home = tempdir().unwrap();
        let out = Command::new(bin())
            .args(["doctor", "--json"])
            .env("HOME", fake_home.path())
            .env_remove("GBRAIN_NEXT_DIR")
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(1),
            "missing default store doctor must fail closed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let err: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(err["code"], "rust_store_unreadable");
        assert_eq!(err["reason"], "store_missing");
        let fix_cmd = err["fix"]["command"].as_str().expect("fix.command present");
        assert!(
            fix_cmd.contains("gbrain-next init --brain"),
            "unexpected fix.command: {fix_cmd}"
        );

        let st_out = Command::new(bin())
            .args(["doctor", "--selftest", "--json"])
            .env("HOME", fake_home.path())
            .env_remove("GBRAIN_NEXT_DIR")
            .output()
            .unwrap();
        assert!(st_out.status.success(), "doctor --selftest must succeed");
        let st_doc: Value = serde_json::from_slice(&st_out.stdout).unwrap();
        assert_eq!(st_doc["ok"], true);
    }

    // 3. --flag=value parsing, unknown flag =secret redaction, subcommand --help, unknown command --json.
    {
        let dir = tempdir().unwrap();
        let b = dir.path().to_str().unwrap();
        let (code, init_v, stderr) = run_cli_json(&[
            "init",
            &format!("--brain={b}"),
            "--compaction-mode=defer",
            "--compact-deadline-ms=500",
            "--json",
        ]);
        assert_eq!(code, 0, "init --flag=value failed: {init_v} {stderr}");

        let flag_val = format!("{}-{}", "redacted-value-sentinel", "alpha");
        let (code, err, stderr) = run_cli_json(&[
            "list",
            &format!("--key={flag_val}"),
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(code, 2);
        assert_eq!(err["code"], "invalid_params");
        let combined = format!("{err} {stderr}");
        assert!(
            !combined.contains(&flag_val),
            "unknown --key=<val> leaked raw value: {combined}"
        );

        for sub in ["put", "doctor", "index", "serve", "import"] {
            let (hc, hout, _) = run_cli(&[sub, "--help"]);
            assert_eq!(hc, 0, "{sub} --help must exit 0");
            assert!(
                hout.contains("gbrain-next") && hout.contains(sub),
                "{sub} --help output missing usage: {hout}"
            );
        }

        let (uc, uerr, _) = run_cli_json(&["nonexistent-subcommand", "--json"]);
        assert_eq!(uc, 2);
        assert_eq!(uerr["code"], "invalid_params");
    }

    // 4. import partial failure exits 1 with [gbrain degraded: partial_import], failed_files, and retry_command.
    {
        let dir = tempdir().unwrap();
        let imp = tempdir().unwrap();
        fs::write(imp.path().join("good.md"), "# Good\n\nValid doc.\n").unwrap();
        fs::write(imp.path().join("bad-utf8.md"), [0xff_u8, 0xfe, 0x80]).unwrap();

        let (code, iv, stderr) = run_cli_json(&[
            "import",
            imp.path().to_str().unwrap(),
            &format!("--brain={}", dir.path().display()),
            "--source=notes",
            "--json",
        ]);
        assert_eq!(
            code, 1,
            "partial import must exit 1: iv={iv} stderr={stderr}"
        );
        assert_eq!(iv["extracted_docs"], 1);
        assert_eq!(iv["failed_docs"], 1);
        assert_eq!(iv["degraded"], true);
        assert_eq!(iv["failed_files"].as_array().unwrap().len(), 1);
        assert!(
            iv["retry_command"]
                .as_str()
                .unwrap()
                .contains("gbrain-next import")
        );
        assert!(
            stderr.contains("[gbrain degraded: partial_import]"),
            "stderr missing partial_import banner: {stderr}"
        );
    }

    // 5. index status, index compact [--storage] [--full], doctor non-retryable background error.
    {
        let dir = tempdir().unwrap();
        let b = dir.path().to_str().unwrap();
        let (c0, _, _) = run_cli_json(&[
            "put",
            "alpha",
            &format!("--brain={b}"),
            "--title=Alpha",
            "--body=alpha body content",
            "--compaction-mode=defer",
            "--json",
        ]);
        assert_eq!(c0, 0);

        let (cs, sv, _) = run_cli_json(&["index", "status", &format!("--brain={b}"), "--json"]);
        assert_eq!(cs, 0, "index status failed: {sv}");
        assert_eq!(sv["engine_kind"], "rust-next");

        let (cc, cv, _) = run_cli_json(&[
            "index",
            "compact",
            "--storage",
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(cc, 0, "index compact --storage failed: {cv}");
        assert!(cv["latest_epoch"].as_u64().unwrap() >= 1);

        // Corrupt CURRENT and verify index compact --full repairs it locally via Brain::open_for_repair.
        fs::write(
            dir.path().join(gbrain_next_index::CURRENT_MANIFEST_FILE),
            b"corrupt-json",
        )
        .unwrap();
        let (cf, fv, fse) = run_cli_json(&[
            "index",
            "compact",
            "--full",
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(
            cf, 0,
            "index compact --full must repair corrupt index: {fv} {fse}"
        );

        // Inject non-retryable failure #1 into .gbrain-index-status.json -> doctor --json exits 1 & degraded=true!
        let mut st = read_index_status(dir.path()).unwrap().unwrap();
        st.failed_compactions = 1;
        st.last_error = Some(IndexStatusError {
            code: "database_error".into(),
            message: "EACCES: permission denied".into(),
            retryable: false,
            at_us: 1_765_000_000_000_000,
            attempts: 1,
            fix: Some("fix directory permissions".into()),
            trace_path: None,
        });
        write_index_status_atomic(dir.path(), &st).unwrap();
        let (dc, dv, dse) = run_cli_json(&["doctor", &format!("--brain={b}"), "--json"]);
        assert_eq!(
            dc, 1,
            "doctor must exit 1 on non-retryable background error: {dv}"
        );
        assert_eq!(dv["ok"], false);
        assert_eq!(dv["degraded"], true);
        assert!(dse.contains("[gbrain degraded:"), "stderr={dse}");
    }

    // 6. MCP keyless match:"hybrid" emits result._meta.degraded AND model-visible degraded notice in content!
    {
        let dir = tempdir().unwrap();
        let brain = Brain::open(dir.path(), OpenOptions::default()).unwrap();
        brain
            .local()
            .put_page(PutPageRequest::new(
                SourceNamespace::new("notes").unwrap(),
                PageSlug::new("hyb-1").unwrap(),
                "Hybrid Test",
                "Quantum lattice benchmark hyb9912.",
            ))
            .unwrap();
        let req = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "search",
                "arguments": { "query": "hyb9912", "match": "hybrid" }
            }
        });
        let resp = handle_mcp_request(&brain, CallerAccess::fail_closed_remote(), &req).unwrap();
        assert_eq!(resp["result"]["isError"], false);
        assert_eq!(
            resp["result"]["_meta"]["degraded"],
            "keyless_hybrid_bm25_fallback"
        );
        let content = resp["result"]["content"].as_array().unwrap();
        assert!(
            content.iter().any(|c| c["text"]
                .as_str()
                .is_some_and(|t| t.contains("[gbrain degraded: keyless_hybrid_bm25_fallback]"))),
            "MCP hybrid response missing model-visible degraded notice: {resp}"
        );
    }

    // 7. gbrain-next serve defaults to Background compaction, records peak_uds_clients, and blocks index compact --full with lock_busy fix!
    #[cfg(unix)]
    {
        let dir = tempdir().unwrap();
        let b = dir.path().to_str().unwrap();
        let (ic, _, _) = run_cli_json(&["init", &format!("--brain={b}"), "--json"]);
        assert_eq!(ic, 0);

        let mut owner = LocalChildGuard(Some(
            Command::new(bin())
                .args(["serve", &format!("--brain={b}")])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn serve owner"),
        ));
        let sp = dir.path().join(".gbrain-owner.sock");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !sp.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(sp.exists(), "owner socket did not appear");

        // While serve holds the lock, index compact --full MUST fail locally with rust_store_locked and stop-serve fix (NEVER forward over UDS!).
        let (lc, lv, _) = run_cli_json(&[
            "index",
            "compact",
            "--full",
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(
            lc, 1,
            "index compact --full while serve active must fail: {lv}"
        );
        assert_eq!(lv["code"], "rust_store_locked");
        assert!(
            lv["fix"]["command"]
                .as_str()
                .unwrap_or("")
                .contains("stop gbrain-next serve"),
            "unexpected lock fix: {lv}"
        );

        // Connect a UDS client via second serve process -> records peak_uds_clients >= 1 in .gbrain-index-status.json!
        let mut client = Command::new(bin())
            .args(["serve", &format!("--brain={b}")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn serve client");
        {
            let cin = client.stdin.as_mut().unwrap();
            writeln!(cin, "{}", json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
            cin.flush().unwrap();
        }
        drop(client.stdin.take());
        let cout = client.wait_with_output().unwrap();
        assert!(cout.status.success());

        if let Some(mut o) = owner.0.take() {
            drop(o.stdin.take());
            let _ = o.wait();
        }

        let st = read_index_status(dir.path())
            .unwrap()
            .expect(".gbrain-index-status.json written by serve");
        assert_eq!(st.mode, "background");
        assert!(
            st.peak_uds_clients >= 1,
            "expected peak_uds_clients >= 1, got {}",
            st.peak_uds_clients
        );
        assert!(dir.path().join(INDEX_STATUS_FILE).is_file());
    }

    // 8. Pass 1 hardening: index compact --readonly/--full refusal, negative flags, CLI hybrid degraded banner, unknown --flag=secret redaction.
    {
        let dir = tempdir().unwrap();
        let b = dir.path().to_str().unwrap();
        let (ic, _, _) = run_cli_json(&["init", &format!("--brain={b}"), "--json"]);
        assert_eq!(ic, 0);
        let (pc, _, _) = run_cli_json(&[
            "put",
            "hdoc",
            "--title",
            "Hybrid Doc",
            "--body",
            "# Hybrid Doc\n\nkeyless hybrid banner probe",
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(pc, 0);

        // CLI search --match hybrid emits [gbrain degraded: keyless_hybrid_bm25_fallback] on stderr!
        let (hc, hv, hse) = run_cli_json(&[
            "search",
            "hybrid",
            "--match",
            "hybrid",
            &format!("--brain={b}"),
            "--json",
        ]);
        assert_eq!(hc, 0, "hybrid search failed: {hv}");
        assert_eq!(hv["degraded"], "keyless_hybrid_bm25_fallback");
        assert!(
            hse.contains("[gbrain degraded: keyless_hybrid_bm25_fallback]"),
            "CLI hybrid search stderr must include degraded notice: {hse}"
        );

        // index compact --readonly and --full --readonly refused!
        let bflag = format!("--brain={b}");
        for extra in [vec!["--readonly"], vec!["--full", "--readonly"]] {
            let mut argv = vec!["index", "compact", bflag.as_str(), "--json"];
            argv.extend(extra);
            let (rc, rv, _) = run_cli_json(&argv);
            assert_eq!(rc, 2, "expected exit 2 for readonly compact: {rv}");
            assert_eq!(rv["code"], "invalid_params");
        }
        // index status --full / --storage refused!
        for bad in ["--full", "--storage"] {
            let (sc, sv, _) =
                run_cli_json(&["index", "status", bad, &format!("--brain={b}"), "--json"]);
            assert_eq!(sc, 2, "expected exit 2 for index status {bad}: {sv}");
            assert_eq!(sv["code"], "invalid_params");
        }
        // Negative flag validation: invalid compaction-mode, invalid compact-deadline-ms, --selftest on search.
        for bad_args in [
            vec![
                "search",
                "x",
                "--compaction-mode=bogus",
                bflag.as_str(),
                "--json",
            ],
            vec![
                "search",
                "x",
                "--compact-deadline-ms=abc",
                bflag.as_str(),
                "--json",
            ],
            vec!["search", "x", "--selftest", bflag.as_str(), "--json"],
        ] {
            let (bc, bv, _) = run_cli_json(&bad_args);
            assert_eq!(bc, 2, "expected exit 2 for {bad_args:?}: {bv}");
            assert_eq!(bv["code"], "invalid_params");
        }
        // Boolean flag with =value rejected with exit 2 and invalid_params.
        let jv_out = Command::new(bin())
            .args(["search", "x", "--json=true", bflag.as_str()])
            .output()
            .expect("run --json=true");
        assert_eq!(jv_out.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&jv_out.stderr).contains("invalid_params"));
        // Unknown --flag=secret in abi-info and execute strips =secret!
        for sub in ["abi-info", "execute"] {
            let out = Command::new(bin())
                .args([sub, "--unknown-flag=topsecretval"])
                .output()
                .expect("run bin");
            assert_eq!(out.status.code(), Some(2));
            let se = String::from_utf8_lossy(&out.stderr);
            assert!(
                !se.contains("topsecretval"),
                "{sub} leaked flag value in stderr: {se}"
            );
            assert!(se.contains("--unknown-flag"));
        }
    }
}

#[test]
fn pass6_migrate_legacy_forgotten_row_preserves_parity_and_blocks_resurrection() {
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    let bundle = json!({
        "pages": [
            {
                "source": "work",
                "slug": "legacy-page",
                "page_type": "note",
                "title": "Legacy Page",
                "body": "# Legacy Page

Prose linking [[public-target]].

## Facts
<!-- gbrain:facts:begin -->
| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~legacy migrated secret [[secret-target]]~~ | fact | high | private | notable |  |  |  | forgotten: old |
| 2 | Active migrated fact | fact | high | public | notable |  |  |  |  |
<!-- gbrain:facts:end -->
",
                "effective_date_us": 1_700_000_002 * 1_000_000_i64,
                "aliases": ["Legacy P"],
                "links": [
                    {"to_slug": "secret-target", "link_type": "wiki_link"},
                    {"to_slug": "public-target", "link_type": "mentions"}
                ]
            },
            {
                "source": "work",
                "slug": "public-target",
                "page_type": "note",
                "title": "Public Target",
                "body": "# Public Target

Clean target.",
                "effective_date_us": 1_700_000_001 * 1_000_000_i64,
                "aliases": [],
                "links": []
            }
        ]
    });
    fs::write(
        src_dir.path().join("export.json"),
        serde_json::to_vec_pretty(&bundle).unwrap(),
    )
    .unwrap();
    let (code, out, err) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        src_dir.path().to_str().unwrap(),
        "--brain",
        dst_dir.path().to_str().unwrap(),
        "--json",
    ]);
    assert_eq!(
        code, 0,
        "migrate must succeed with parity=100%: {err} / {out}"
    );
    assert_eq!(out["parity_100_percent"], true);
    assert_eq!(out["ok"], true);

    let brain = Brain::open(dst_dir.path(), OpenOptions::default()).unwrap();
    let local = brain.local();
    let doc = local
        .get_page(
            &SourceNamespace::new("work").unwrap(),
            &PageSlug::new("legacy-page").unwrap(),
        )
        .unwrap();
    assert!(!doc.body.contains("legacy migrated secret"));
    assert!(doc.body.contains("[withdrawn:"));
    assert!(doc.body.contains("Active migrated fact"));
    assert!(
        !doc.links
            .iter()
            .any(|l| l.to_slug.as_str() == "secret-target")
    );
    assert!(
        doc.links
            .iter()
            .any(|l| l.to_slug.as_str() == "public-target")
    );
    let err = local
        .remember(
            (
                &SourceNamespace::new("work").unwrap(),
                &PageSlug::new("legacy-page").unwrap(),
            ),
            "legacy migrated secret [[secret-target]]",
            "fact",
            "user_said",
            "cli",
            None,
        )
        .unwrap_err();
    assert_eq!(err.code(), "fact_withdrawn");

    // Preflight MUST reject same-page legacy forgotten + active contradiction in BOTH --dry-run and live migrate without creating target/store.redb.
    let bad_src = tempdir().unwrap();
    let bad_dst = tempdir().unwrap();
    let bad_bundle = json!({
        "pages": [
            {
                "source": "work",
                "slug": "contra-page",
                "page_type": "note",
                "title": "Contra Page",
                "body": "# Contra\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~dup secret claim~~ | fact | high | private | notable |  |  |  | forgotten: old |\n| 2 | dup secret claim | fact | high | public | notable |  |  |  |  |\n<!-- gbrain:facts:end -->\n",
                "effective_date_us": 1_700_000_002 * 1_000_000_i64,
                "aliases": [],
                "links": []
            }
        ]
    });
    fs::write(
        bad_src.path().join("export.json"),
        serde_json::to_vec_pretty(&bad_bundle).unwrap(),
    )
    .unwrap();
    let (dc, dv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        bad_src.path().to_str().unwrap(),
        "--brain",
        bad_dst.path().to_str().unwrap(),
        "--dry-run",
        "--json",
    ]);
    assert_ne!(dc, 0);
    assert_eq!(dv["code"], "fact_withdrawn");
    assert!(!bad_dst.path().join("store.redb").exists());
    let (lc, lv, _) = run_cli_json(&[
        "migrate",
        "--from-pglite",
        bad_src.path().to_str().unwrap(),
        "--brain",
        bad_dst.path().to_str().unwrap(),
        "--json",
    ]);
    assert_ne!(lc, 0);
    assert_eq!(lv["code"], "fact_withdrawn");
    assert!(!bad_dst.path().join("store.redb").exists());

    // Also test ~~[withdrawn:<16hex>]~~ + active row AND legacy forgotten: + struck superseded plaintext row.
    let h16_tag = gbrain_next_storage::fact_fingerprint_v2_hex("tag secret claim")[..16].to_owned();
    for (case_name, body_case) in [
        (
            "tag16-vs-active",
            format!(
                "# TagContra\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~[withdrawn:{h16_tag}]~~ | fact | high | private | notable |  |  |  |  |\n| 2 | tag secret claim | fact | high | public | notable |  |  |  |  |\n<!-- gbrain:facts:end -->\n"
            ),
        ),
        (
            "forgotten-vs-superseded",
            "# SupContra\n\n## Facts\n<!-- gbrain:facts:begin -->\n| # | Claim | Kind | Confidence | Visibility | Notability | Valid From | Valid Until | Source | Context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ~~sup secret claim~~ | fact | high | private | notable |  |  |  | forgotten: old |\n| 2 | ~~sup secret claim~~ | fact | high | public | notable |  |  |  | superseded by #3 |\n<!-- gbrain:facts:end -->\n"
                .to_owned(),
        ),
    ] {
        let c_src = tempdir().unwrap();
        let c_dst = tempdir().unwrap();
        let c_bundle = json!({
            "pages": [{
                "source": "work",
                "slug": case_name,
                "page_type": "note",
                "title": case_name,
                "body": body_case,
                "effective_date_us": 1_700_000_003 * 1_000_000_i64,
                "aliases": [],
                "links": []
            }]
        });
        fs::write(
            c_src.path().join("export.json"),
            serde_json::to_vec_pretty(&c_bundle).unwrap(),
        )
        .unwrap();
        let (dc2, dv2, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            c_src.path().to_str().unwrap(),
            "--brain",
            c_dst.path().to_str().unwrap(),
            "--dry-run",
            "--json",
        ]);
        assert_ne!(dc2, 0, "{case_name} dry-run");
        assert_eq!(dv2["code"], "fact_withdrawn", "{case_name} dry-run");
        assert!(!c_dst.path().join("store.redb").exists());
        let (lc2, lv2, _) = run_cli_json(&[
            "migrate",
            "--from-pglite",
            c_src.path().to_str().unwrap(),
            "--brain",
            c_dst.path().to_str().unwrap(),
            "--json",
        ]);
        assert_ne!(lc2, 0, "{case_name} live");
        assert_eq!(lv2["code"], "fact_withdrawn", "{case_name} live");
        assert!(!c_dst.path().join("store.redb").exists());
    }
}
