//! End-to-end Layer-1 tests for `gbrain-next-standalone`:
//! - `StandaloneKernel` contract handshake & schema drift failure
//! - W1 positive controls with non-spoofable `AtomicU64` native counters
//! - Panic isolation (`catch_unwind`) + kernel poisoning + URL/secret redaction
//! - `StdioRpcServer` (MCP JSON-RPC 2.0) `RemoteOnly` ceiling enforcement
//! - Native `gbrain-next` CLI binary end-to-end execution & canonical exit codes

use std::io::{BufReader, Cursor, Write};
use std::process::{Command, Stdio};

use std::sync::{Arc, Barrier};

use gbrain_next_domain::{
    ChunkPolicyMeta, CountStatus, EXPECTED_SCHEMA_FINGERPRINT_FNV1A, FactId, FactRecord,
    HandleTrustCeiling, IncompleteReason, KernelCommand, KernelError, KernelResponse, MemberId,
    NativeCounters, NonEmptyVec, OwnerUnavailableReason, PageSlug, PredicateState, Principal,
    RemotePolicy, SafeText, SourceNamespace, TimestampUs, VectorColumn, VectorElementType,
    VectorSpace, WireAccessScope, WireCallerAccess, WireEnvelope,
};
use gbrain_next_standalone::stdio_rpc::StdioRpcServer;
use gbrain_next_standalone::{KernelConfig, StandaloneKernel, generate_tx_token};
use serde_json::{Value, json};

#[test]
fn open_contract_handshake_and_drift_rejection() {
    let ok_cfg = KernelConfig {
        trust_ceiling: HandleTrustCeiling::LocalFull,
        expected_schema_fingerprint: Some(EXPECTED_SCHEMA_FINGERPRINT_FNV1A.to_owned()),
    };
    let kernel = StandaloneKernel::open(&ok_cfg).expect("matching digest opens cleanly");
    let doctor = kernel.doctor();
    assert!(
        doctor.ok,
        "doctor checks must all pass: {:?}",
        doctor.checks
    );
    assert_eq!(
        doctor.abi.schema_fingerprint_fnv1a,
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A
    );

    let bad_cfg = KernelConfig {
        trust_ceiling: HandleTrustCeiling::RemoteOnly,
        expected_schema_fingerprint: Some("deadbeefcafebabe".to_owned()),
    };
    assert!(matches!(
        StandaloneKernel::open(&bad_cfg),
        Err(KernelError::ContractMismatch { .. })
    ));

    // CSPRNG TxToken uniqueness check.
    let t1 = generate_tx_token().expect("csprng token 1");
    let t2 = generate_tx_token().expect("csprng token 2");
    assert_ne!(t1, t2);
}

#[test]
fn w1_positive_controls_and_remote_no_existence_oracle() {
    let kernel = StandaloneKernel::open_remote_only().unwrap();
    let before = NativeCounters::snapshot();

    // Positive control: public page allowed, TIM-37 excludes briefings/ unless prefix="briefings".
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let scan_resp = kernel
        .execute(KernelCommand::SalienceScan {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            slug_prefix: None,
            limit: 10,
        })
        .unwrap();
    match scan_resp {
        KernelResponse::SalienceScan {
            entries,
            rows_scanned,
        } => {
            assert_eq!(
                rows_scanned, 2,
                "W1: must count only authorized rows (2 public rows, excluding 2 unauthorized rows)"
            );
            assert!(
                entries
                    .iter()
                    .any(|e| e.slug.as_str() == "companies/acme-example"),
                "W1 positive control must return authorized public page"
            );
            assert!(
                !entries
                    .iter()
                    .any(|e| e.slug.as_str().starts_with("briefings/")),
                "TIM-37 must exclude briefings/ by default"
            );
            assert!(
                !entries.iter().any(|e| e.slug.as_str().contains("private")),
                "private page must never leak to default remote caller"
            );
        }
        other => panic!("unexpected response: {other:?}"),
    }

    // Remote point-get of private page vs nonexistent AclRef returns byte-identical not_found.
    let err_private = kernel
        .execute(KernelCommand::CheckAccess {
            scope: WireAccessScope::default(),
            target_source: SourceNamespace::new("work").unwrap(),
            target_slug: PageSlug::new("daily/2026-12-15-private").unwrap(),
            acl_ref: 1,
        })
        .unwrap_err();
    let err_absent = kernel
        .execute(KernelCommand::CheckAccess {
            scope: WireAccessScope::default(),
            target_source: SourceNamespace::new("work").unwrap(),
            target_slug: PageSlug::new("does/not-exist").unwrap(),
            acl_ref: 9999,
        })
        .unwrap_err();
    assert_eq!(
        serde_json::to_vec(&err_private).unwrap(),
        serde_json::to_vec(&err_absent).unwrap(),
        "remote hidden vs absent point-get must be byte-identical (no existence oracle)"
    );

    // RemoteOnly handle refuses remote=false and increments scope_refusals counter.
    let scope_err = kernel
        .execute(KernelCommand::SalienceScan {
            scope: WireAccessScope {
                remote: false,
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            slug_prefix: None,
            limit: 5,
        })
        .unwrap_err();
    assert_eq!(scope_err.error_mapping().code, "permission_denied");

    // Seed custom labelled_only test entry on remote kernel.
    let work = SourceNamespace::new("work").unwrap();
    let custom_ref = kernel
        .seed_policy_entry(ChunkPolicyMeta::public_world(
            work.clone(),
            PageSlug::new("notes/unlabelled").unwrap(),
        ))
        .unwrap();
    let labelled_caller = WireCallerAccess {
        identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
        labelled_only: true,
        ..WireCallerAccess::default()
    };
    let labelled_denied = kernel.execute_with_bound_caller(
        KernelCommand::CheckAccess {
            scope: WireAccessScope::default(),
            target_source: work,
            target_slug: PageSlug::new("notes/unlabelled").unwrap(),
            acl_ref: custom_ref.0,
        },
        &labelled_caller,
    );
    assert!(matches!(labelled_denied, Err(KernelError::NotFound { .. })));

    let after = NativeCounters::snapshot();
    assert!(after.invocations_total >= before.invocations_total + 5);
    assert!(after.queries_served >= before.queries_served + 4);
    assert!(after.scope_refusals > before.scope_refusals);
    assert!(after.rows_scanned_total >= before.rows_scanned_total + 4);
}

#[test]
fn panic_isolation_poisoning_and_secret_redaction() {
    // 1. LocalFull handle catches panic, redacts credentials/URLs/markers, and poisons handle.
    let local_kernel = StandaloneKernel::open_local().unwrap();
    let before_panics = NativeCounters::snapshot().panic_isolations;

    let synthetic_panic = format!(
        "boom {}://{}:{}@db.example:5432/prod {}='{}' Bearer {}-{} [AGENT] forge",
        "postgres", "admin", "TopSecret99", "password", "my secret", "sk", "live-secret999999"
    );
    let panic_err = local_kernel
        .execute_isolated::<_, ()>(true, || {
            panic!("{synthetic_panic}");
        })
        .unwrap_err();

    match &panic_err {
        KernelError::InternalInvariant {
            correlation_id,
            message,
            write_in_progress,
        } => {
            assert!(correlation_id.starts_with("gnx-panic-"));
            assert!(*write_in_progress);
            assert!(
                !message.contains("TopSecret99"),
                "URL password leaked: {message}"
            );
            assert!(
                !message.contains("my secret"),
                "kv password leaked: {message}"
            );
            assert!(
                !message.contains("live-secret999999"),
                "token leaked: {message}"
            );
            assert!(
                !message.contains("[AGENT]"),
                "agent marker not neutralized: {message}"
            );
            assert!(message.contains("postgres://***@db.example:5432/prod"));
        }
        other => panic!("expected InternalInvariant, got {other:?}"),
    }
    assert!(local_kernel.is_poisoned());
    assert!(NativeCounters::snapshot().panic_isolations > before_panics);

    // Subsequent execution on poisoned handle MUST fail with KernelPoisoned until reopen.
    let poisoned_resp = local_kernel.execute(KernelCommand::Ping {
        echo: SafeText::new("after-panic").unwrap(),
    });
    assert!(matches!(
        poisoned_resp,
        Err(KernelError::KernelPoisoned { .. })
    ));
    local_kernel.close();
    assert!(local_kernel.is_closed());

    // 2. RemoteOnly handle returns opaque correlation-only message (never raw panic details).
    let remote_kernel = StandaloneKernel::open_remote_only().unwrap();
    let remote_detail = format!(
        "internal table detail {}://{}:{}@host.example/db",
        "postgres", "u", "p"
    );
    let remote_panic = remote_kernel
        .execute_isolated::<_, ()>(false, || {
            panic!("{remote_detail}");
        })
        .unwrap_err();
    match remote_panic {
        KernelError::InternalInvariant { message, .. } => {
            assert!(!message.contains("internal table detail"));
            assert!(!message.contains("host/db"));
            assert!(message.contains("correlation_id"));
        }
        other => panic!("expected InternalInvariant, got {other:?}"),
    }
}

#[test]
fn stdio_json_rpc_mcp_remote_only_enforcement() {
    // StdioRpcServer MUST refuse a LocalFull handle.
    let local_handle = StandaloneKernel::open_local().unwrap();
    assert!(matches!(
        StdioRpcServer::from_kernel(local_handle),
        Err(KernelError::UnauthorizedScope { .. })
    ));

    let server = StdioRpcServer::open_remote_only().unwrap();
    let input = [
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"exhaustive_set_query","arguments":{"scope":{},"as_of_us":1765800000000000,"universe":"incomplete_extraction"}}}"#,
        r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"salience_scan","arguments":{"scope":{"remote":false},"as_of_us":1765800000000000,"limit":5}}}"#,
        r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"ping","arguments":{"echo":"hi","bogusKey":123}}}"#,
        r#"{"jsonrpc":"2.0","id":6,"method":"shutdown","params":{}}"#,
    ]
    .join("\n")
        + "\n";

    let mut out_buf = Vec::new();
    server
        .serve(BufReader::new(Cursor::new(input.as_bytes())), &mut out_buf)
        .unwrap();

    let lines: Vec<Value> = String::from_utf8(out_buf)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    // 6 replies (notification produces no reply).
    assert_eq!(lines.len(), 6);

    // id=1 initialize returns pinned schema digest + remote_only ceiling.
    assert_eq!(lines[0]["id"], json!(1));
    assert_eq!(
        lines[0]["result"]["gbrain_abi"]["trust_ceiling"],
        json!("remote_only")
    );
    assert_eq!(
        lines[0]["result"]["gbrain_abi"]["schema_fingerprint_fnv1a"],
        json!(EXPECTED_SCHEMA_FINGERPRINT_FNV1A)
    );

    // id=2 tools/list lists contract tools.
    assert!(lines[1]["result"]["tools"].as_array().unwrap().len() >= 8);

    // id=3 exhaustive_set_query incomplete_extraction over RemoteOnly MCP => both axes fail closed
    // (IncompleteCorpusExtraction + PolicyFailClosed), count=null; trusted local still proves Case (v)
    // (structured_index_complete=true, originating_corpus_complete=false, count=null).
    assert_eq!(lines[2]["result"]["isError"], json!(false));
    let env3: WireEnvelope =
        serde_json::from_str(lines[2]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    match env3 {
        WireEnvelope::Success(s) => match s.result {
            KernelResponse::ExhaustiveSet(rep) => {
                assert!(!rep.complete);
                assert!(!rep.structured_index_complete);
                assert!(!rep.originating_corpus_complete);
                assert!(
                    rep.incomplete_reasons
                        .contains(&IncompleteReason::IncompleteCorpusExtraction)
                );
                assert!(
                    rep.incomplete_reasons
                        .contains(&IncompleteReason::PolicyFailClosed)
                );
                assert_eq!(rep.count_status, CountStatus::Unknown);
                assert_eq!(rep.count, None);
            }
            other => panic!("unexpected result: {other:?}"),
        },
        WireEnvelope::Error(e) => panic!("unexpected error: {e:?}"),
    }
    let local_case_v = StandaloneKernel::open_local().unwrap();
    match local_case_v
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                ..WireAccessScope::default()
            },
            as_of_us: TimestampUs::from_secs(1_765_800_000).unwrap(),
            universe: SafeText::new("incomplete_extraction").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert!(rep.structured_index_complete);
            assert!(!rep.originating_corpus_complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
        }
        other => panic!("unexpected result: {other:?}"),
    }

    // id=4 remote=false over MCP MUST fail with isError=true & permission_denied.
    assert_eq!(lines[3]["result"]["isError"], json!(true));
    let env4: WireEnvelope =
        serde_json::from_str(lines[3]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    match env4 {
        WireEnvelope::Error(e) => assert_eq!(e.mapping.code, "permission_denied"),
        WireEnvelope::Success(_) => panic!("MCP must refuse remote=false"),
    }

    // id=5 unknown camelCase key rejected with invalid_params (exit 2).
    assert_eq!(lines[4]["result"]["isError"], json!(true));
    let env5: WireEnvelope =
        serde_json::from_str(lines[4]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    match env5 {
        WireEnvelope::Error(e) => {
            assert_eq!(e.mapping.code, "invalid_params");
            assert_eq!(e.mapping.exit_code, 2);
        }
        WireEnvelope::Success(_) => panic!("unknown field must fail"),
    }

    // id=6 shutdown closes kernel cleanly.
    assert_eq!(lines[5]["result"]["closed"], json!(true));
    assert!(server.kernel().is_closed());
}

#[test]
fn cli_binary_end_to_end_and_exit_codes() {
    let bin = env!("CARGO_BIN_EXE_gbrain-next");

    // 1. abi-info --json
    let abi_out = Command::new(bin)
        .args(["abi-info", "--json"])
        .output()
        .unwrap();
    assert!(abi_out.status.success());
    let abi_val: Value = serde_json::from_slice(&abi_out.stdout).unwrap();
    assert_eq!(
        abi_val["schema_fingerprint_fnv1a"],
        json!(EXPECTED_SCHEMA_FINGERPRINT_FNV1A)
    );
    assert_eq!(abi_val["trust_ceiling"], json!("local_full"));

    // 2. doctor --selftest --json (M0 in-memory self-check) + bare doctor --json failing closed on missing store
    let doc_out = Command::new(bin)
        .args(["doctor", "--selftest", "--json"])
        .output()
        .unwrap();
    assert!(doc_out.status.success());
    let doc_val: Value = serde_json::from_slice(&doc_out.stdout).unwrap();
    assert_eq!(doc_val["ok"], json!(true));

    let empty_home = std::env::temp_dir().join(format!(
        "gbrain-next-empty-home-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&empty_home);
    std::fs::create_dir_all(&empty_home).unwrap();
    let miss_out = Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &empty_home)
        .env_remove("GBRAIN_NEXT_DIR")
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&empty_home);
    assert_eq!(miss_out.status.code(), Some(1));
    let miss_val: Value = serde_json::from_slice(&miss_out.stdout).unwrap();
    assert_eq!(miss_val["code"], json!("rust_store_unreadable"));
    assert_eq!(miss_val["reason"], json!("store_missing"));

    // 3. execute with unknown camelCase field -> exit code 2 (invalid_params).
    let bad_out = Command::new(bin)
        .args([
            "execute",
            "--json",
            r#"{"op":"ping","params":{"echo":"x","unknownKey":1}}"#,
        ])
        .output()
        .unwrap();
    assert_eq!(bad_out.status.code(), Some(2));
    let bad_val: Value = serde_json::from_slice(&bad_out.stdout).unwrap();
    assert_eq!(bad_val["mapping"]["code"], json!("invalid_params"));

    // 4. execute --remote attempting remote=false -> exit code 1 (permission_denied).
    let perm_out = Command::new(bin)
        .args([
            "execute",
            "--remote",
            "--json",
            r#"{"op":"salience_scan","params":{"scope":{"remote":false},"as_of_us":1765800000000000,"limit":5}}"#,
        ])
        .output()
        .unwrap();
    assert_eq!(perm_out.status.code(), Some(1));
    let perm_val: Value = serde_json::from_slice(&perm_out.stdout).unwrap();
    assert_eq!(perm_val["mapping"]["code"], json!("permission_denied"));

    // 5. Spawn real serve-stdio child process and exchange JSON-RPC frames over pipes.
    let mut child = Command::new(bin)
        .arg("serve-stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{}}}}"#
        )
        .unwrap();
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"shutdown","params":{{}}}}"#
        )
        .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let resp_lines: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(resp_lines.len(), 2);
    assert_eq!(
        resp_lines[0]["result"]["gbrain_abi"]["trust_ceiling"],
        json!("remote_only")
    );
    assert_eq!(resp_lines[1]["result"]["closed"], json!(true));
}

#[test]
fn workspace_manifests_pin_zero_bun_msrv_and_lockfile() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .expect("repo root above rust-next/crates/gbrain-next-standalone");

    let cargo_toml = std::fs::read_to_string(repo_root.join("rust-next/Cargo.toml"))
        .expect("rust-next/Cargo.toml");
    let cargo_lock = std::fs::read_to_string(repo_root.join("rust-next/Cargo.lock"))
        .expect("rust-next/Cargo.lock");
    let toolchain = std::fs::read_to_string(repo_root.join("rust-next/rust-toolchain.toml"))
        .expect("rust-next/rust-toolchain.toml");

    assert!(cargo_toml.contains(r#"edition = "2024""#));
    assert!(cargo_toml.contains(r#"rust-version = "1.99""#));
    assert!(cargo_toml.contains(r#"unsafe_code = "forbid""#));
    assert!(toolchain.contains(r#"channel = "1.99.0""#));
    assert!(cargo_lock.contains(r#"name = "gbrain-next-domain""#));
    assert!(cargo_lock.contains(r#"name = "gbrain-next-standalone""#));
    for forbidden in [
        r#"name = "tokio""#,
        r#"name = "napi""#,
        r#"name = "hyper""#,
        r#"name = "reqwest""#,
    ] {
        assert!(
            !cargo_lock.contains(forbidden),
            "standalone M0 lockfile must not pull {forbidden}"
        );
    }
}

#[test]
fn pass1_security_hardening_regressions() {
    use gbrain_next_domain::{VectorColumn, VectorElementType, VectorSpace};

    let kernel = StandaloneKernel::open_remote_only().unwrap();
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();

    // 1. CheckAccess rejects mismatched (target_source, target_slug) vs acl_ref (no AclRef swap oracle).
    let mismatch_err = kernel
        .execute(KernelCommand::CheckAccess {
            scope: WireAccessScope::default(),
            target_source: SourceNamespace::new("work").unwrap(),
            target_slug: PageSlug::new("daily/2026-12-15-private").unwrap(),
            acl_ref: 0, // AclRef(0) belongs to companies/acme-example, NOT daily/2026-12-15-private
        })
        .unwrap_err();
    assert!(matches!(mismatch_err, KernelError::NotFound { .. }));

    // 2. RegisterVectorSpace is refused on RemoteOnly handles.
    let reg_err = kernel
        .execute(KernelCommand::RegisterVectorSpace {
            space: VectorSpace::new(
                "space-remote-blocked",
                VectorColumn::ContentChunkEmbedding,
                "voyage-4-lite",
                128,
                VectorElementType::F32,
            )
            .unwrap(),
        })
        .unwrap_err();
    assert!(matches!(reg_err, KernelError::UnauthorizedScope { .. }));

    // 3. EvaluateFacts respects access scope & as_of_us (excludes future facts and private entities).
    let early_ts = TimestampUs::from_secs(1_000_000_000).unwrap();
    let early_facts = kernel
        .execute(KernelCommand::EvaluateFacts {
            scope: WireAccessScope::default(),
            as_of_us: early_ts,
            query_aliases: Vec::new(),
        })
        .unwrap();
    match early_facts {
        KernelResponse::FactEvaluation(ev) => {
            assert!(
                ev.active_facts.is_empty(),
                "as_of_us before recorded_at must return zero facts"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // 4. ExhaustiveSetQuery respects access scope and local handle enforces MAX_VECTOR_SPACES=64.
    let ex_early = kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap();
    match ex_early {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(
                rep.incomplete_reasons,
                vec![IncompleteReason::PolicyFailClosed]
            );
            assert!(
                !rep.qualifying_entity_ids
                    .iter()
                    .any(|e| e.as_str().contains("private")),
                "remote ExhaustiveSetQuery must never expose private entities"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    let local = StandaloneKernel::open_local().unwrap();
    match local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(rep.complete);
            assert_eq!(rep.count_status, CountStatus::Exact);
            assert_eq!(rep.count, Some(2));
        }
        other => panic!("unexpected: {other:?}"),
    }
    // Seeded kernel starts with default spaces; fill up to 64 and verify next registration fails.
    let mut overflow_hit = false;
    for i in 0..70_u32 {
        let res = local.execute(KernelCommand::RegisterVectorSpace {
            space: VectorSpace::new(
                format!("vs-{i}"),
                VectorColumn::ContentChunkEmbedding,
                "test-embed",
                64,
                VectorElementType::F32,
            )
            .unwrap(),
        });
        if matches!(res, Err(KernelError::InvalidArgument { .. })) {
            overflow_hit = true;
            break;
        }
        res.unwrap();
    }
    assert!(
        overflow_hit,
        "MAX_VECTOR_SPACES=64 cap must reject unbounded registrations"
    );

    // 5. StdioRpcServer rejects client-supplied caller_access, oversized lines (>1 MiB),
    //    disallowed tools (register_vector_space), and post-shutdown requests.
    let server = StdioRpcServer::open_remote_only().unwrap();
    let spoof_req = r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"salience_scan","arguments":{"scope":{"remote":true,"caller_access":{"owner":true}},"as_of_us":1765800000000000,"limit":5}}}"#;
    let reg_req = r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"register_vector_space","arguments":{"space":{"space_id":"x","column":"content_chunk_embedding","model":"m","dims":8,"element_type":"f32"}}}}"#;
    let shutdown_req = r#"{"jsonrpc":"2.0","id":12,"method":"shutdown","params":{}}"#;
    let post_shutdown_req = r#"{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"ping","arguments":{"echo":"after"}}}"#;
    let input = format!("{spoof_req}\n{reg_req}\n{shutdown_req}\n{post_shutdown_req}\n");
    let mut out = Vec::new();
    server
        .serve(BufReader::new(Cursor::new(input.as_bytes())), &mut out)
        .unwrap();
    let replies: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    // Shutdown terminates the serve loop immediately so post-shutdown frames on the same stream are never dispatched.
    assert_eq!(replies.len(), 3);

    // id=10 caller_access spoof MUST fail at JSON-RPC boundary with -32001 permission_denied.
    assert_eq!(replies[0]["error"]["code"], json!(-32001));
    assert!(
        replies[0]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("permission_denied")
    );

    // id=11 register_vector_space MUST fail with -32601 tool not permitted on RemoteOnly MCP.
    assert_eq!(replies[1]["error"]["code"], json!(-32601));

    // id=12 shutdown closes cleanly.
    assert_eq!(replies[2]["result"]["closed"], json!(true));

    // Calling serve again on an already-closed server rejects id=13 with a JSON-RPC error.
    let mut out_after = Vec::new();
    server
        .serve(
            BufReader::new(Cursor::new(format!("{post_shutdown_req}\n").into_bytes())),
            &mut out_after,
        )
        .unwrap();
    let after_reply: Value =
        serde_json::from_str(String::from_utf8(out_after).unwrap().trim()).unwrap();
    assert!(after_reply["error"].is_object());

    // 6. Oversized frame (>1 MiB) is rejected with JSON-RPC error without OOM.
    let server2 = StdioRpcServer::open_remote_only().unwrap();
    let huge_payload = format!(
        r#"{{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{{"name":"ping","arguments":{{"echo":"{}"}}}}}}"#,
        "a".repeat(1_050_000)
    ) + "\n";
    let mut out2 = Vec::new();
    server2
        .serve(
            BufReader::new(Cursor::new(huge_payload.as_bytes())),
            &mut out2,
        )
        .unwrap();
    let huge_reply: Value = serde_json::from_str(String::from_utf8(out2).unwrap().trim()).unwrap();
    assert!(huge_reply["error"].is_object());
    assert_eq!(huge_reply["error"]["code"], json!(-32600));
}

#[test]
fn defect3_fact_privacy_bypass_gbra575() {
    let local = StandaloneKernel::open_local().unwrap();
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();

    let page_only_scope = WireAccessScope {
        remote: false,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice.clone()],
            private_readable_sources: vec![work],
            private_fact_sources: Vec::new(),
            apply_remote_read_policy: true,
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    };
    let resp = local
        .execute(KernelCommand::EvaluateFacts {
            scope: page_only_scope,
            as_of_us: as_of,
            query_aliases: Vec::new(),
        })
        .unwrap();
    match resp {
        KernelResponse::FactEvaluation(ev) => {
            assert!(
                !ev.active_facts
                    .iter()
                    .any(|f| f.claim.as_str().contains("Private executive")),
                "GBRA-575: private_readable_sources must NOT leak private facts!"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Verified owner with explicit remote_policy.owner_member match sees private fact f4.
    let owner_scope = WireAccessScope {
        remote: false,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice],
            owner: true,
            apply_remote_read_policy: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(MemberId::new("alice-example").unwrap()),
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    };
    let resp2 = local
        .execute(KernelCommand::EvaluateFacts {
            scope: owner_scope,
            as_of_us: as_of,
            query_aliases: Vec::new(),
        })
        .unwrap();
    match resp2 {
        KernelResponse::FactEvaluation(ev) => {
            assert!(
                ev.active_facts
                    .iter()
                    .any(|f| f.claim.as_str().contains("Private executive")),
                "verified owner positive control must see private fact f4"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Positive controls: private_fact_sources and owner DO read private fact f4.
    let fact_grant_resp = local
        .execute(KernelCommand::EvaluateFacts {
            scope: WireAccessScope {
                remote: false,
                exclude_private: true,
                caller_access: Some(WireCallerAccess {
                    identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
                    private_fact_sources: vec![SourceNamespace::new("work").unwrap()],
                    apply_remote_read_policy: true,
                    ..WireCallerAccess::default()
                }),
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            query_aliases: Vec::new(),
        })
        .unwrap();
    match fact_grant_resp {
        KernelResponse::FactEvaluation(ev) => {
            assert!(
                ev.active_facts
                    .iter()
                    .any(|f| f.claim.as_str().contains("Private executive")),
                "private_fact_sources positive control must see private fact f4"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Hidden intermediate supersession: f_pub_new (id=102) -> f_priv_mid (id=101, private) -> f_pub_old (id=100).
    let chain_kernel = StandaloneKernel::open_remote_only().unwrap();
    let t_base = TimestampUs::from_secs(1_765_700_000).unwrap();
    let f_old = gbrain_next_domain::FactId::new(100).unwrap();
    let f_mid = gbrain_next_domain::FactId::new(101).unwrap();
    let f_new = gbrain_next_domain::FactId::new(102).unwrap();
    let f_priv_tip = gbrain_next_domain::FactId::new(103).unwrap();
    let f_pub_untouched = gbrain_next_domain::FactId::new(104).unwrap();
    chain_kernel
        .seed_fact(
            gbrain_next_domain::AclRef(0),
            gbrain_next_domain::FactRecord {
                id: f_old,
                entity_slug: None,
                claim: SafeText::new("chain-old-public-claim").unwrap(),
                supersedes: None,
                recorded_at: t_base,
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        )
        .unwrap();
    chain_kernel
        .seed_fact(
            gbrain_next_domain::AclRef(1), // acl_private
            gbrain_next_domain::FactRecord {
                id: f_mid,
                entity_slug: None,
                claim: SafeText::new("chain-hidden-private-intermediate").unwrap(),
                supersedes: Some(f_old),
                recorded_at: TimestampUs::from_secs(1_765_700_050).unwrap(),
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        )
        .unwrap();
    chain_kernel
        .seed_fact(
            gbrain_next_domain::AclRef(0),
            gbrain_next_domain::FactRecord {
                id: f_new,
                entity_slug: None,
                claim: SafeText::new("chain-new-public-claim").unwrap(),
                supersedes: Some(f_mid),
                recorded_at: TimestampUs::from_secs(1_765_700_090).unwrap(),
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        )
        .unwrap();
    // Unauthorized private tip superseding a public fact must NOT leak existence by hiding the public fact.
    chain_kernel
        .seed_fact(
            gbrain_next_domain::AclRef(0),
            gbrain_next_domain::FactRecord {
                id: f_pub_untouched,
                entity_slug: None,
                claim: SafeText::new("public-fact-under-private-tip").unwrap(),
                supersedes: None,
                recorded_at: t_base,
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        )
        .unwrap();
    chain_kernel
        .seed_fact(
            gbrain_next_domain::AclRef(1),
            gbrain_next_domain::FactRecord {
                id: f_priv_tip,
                entity_slug: None,
                claim: SafeText::new("private-tip-never-leaked").unwrap(),
                supersedes: Some(f_pub_untouched),
                recorded_at: TimestampUs::from_secs(1_765_700_080).unwrap(),
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        )
        .unwrap();

    match chain_kernel
        .execute(KernelCommand::EvaluateFacts {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            query_aliases: Vec::new(),
        })
        .unwrap()
    {
        KernelResponse::FactEvaluation(ev) => {
            let claims: Vec<&str> = ev.active_facts.iter().map(|f| f.claim.as_str()).collect();
            assert!(claims.contains(&"chain-new-public-claim"));
            assert!(
                !claims.contains(&"chain-old-public-claim"),
                "supersession must traverse hidden intermediate without resurrecting f_old: {claims:?}"
            );
            assert!(
                !claims.contains(&"chain-hidden-private-intermediate"),
                "hidden private intermediate must NEVER leak: {claims:?}"
            );
            assert!(
                !claims.contains(&"private-tip-never-leaked"),
                "private tip must NEVER leak"
            );
            assert!(
                claims.contains(&"public-fact-under-private-tip"),
                "unauthorized private tip must not suppress public fact as an existence oracle"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }
}

#[test]
fn defect4_remote_only_refuses_client_caller_access_outside_stdio() {
    let remote = StandaloneKernel::open_remote_only().unwrap();
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();

    let err = remote
        .execute(KernelCommand::SalienceScan {
            scope: WireAccessScope {
                remote: true,
                exclude_private: true,
                caller_access: Some(WireCallerAccess {
                    identity: vec![alice],
                    owner: true,
                    remote_policy: Some(RemotePolicy {
                        owner_member: Some(MemberId::new("alice-example").unwrap()),
                        ..RemotePolicy::default()
                    }),
                    ..WireCallerAccess::default()
                }),
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            slug_prefix: None,
            limit: 10,
        })
        .unwrap_err();
    assert!(
        matches!(err, KernelError::UnauthorizedScope { .. }),
        "RemoteOnly execute() must refuse client caller_access, got: {err:?}"
    );

    let spoof_json = r#"{"op":"salience_scan","params":{"scope":{"remote":true,"caller_access":{"identity":["member:alice-example"],"owner":true,"remote_policy":{"owner_member":"alice-example"}}},"as_of_us":1765800000000000,"limit":10}}"#;
    let raw = remote.execute_json(spoof_json);
    let env: WireEnvelope = serde_json::from_slice(&raw).unwrap();
    match env {
        WireEnvelope::Error(e) => assert_eq!(e.mapping.code, "permission_denied"),
        WireEnvelope::Success(s) => panic!("RemoteOnly execute_json leaked private data: {s:?}"),
    }

    let bin = env!("CARGO_BIN_EXE_gbrain-next");
    let out = Command::new(bin)
        .args(["execute", "--remote", "--json", spoof_json])
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(1),
        "CLI --remote must refuse caller_access"
    );
    let cli_val: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(cli_val["mapping"]["code"], json!("permission_denied"));

    // Positive control: explicit host-bound execute_with_bound_caller with valid remote_policy works on RemoteOnly.
    let bound_owner = WireCallerAccess {
        identity: vec![Principal::parse_strict("member:alice-example").unwrap()],
        owner: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    let bound_resp = remote
        .execute_with_bound_caller(
            KernelCommand::SalienceScan {
                scope: WireAccessScope::default(),
                as_of_us: as_of,
                slug_prefix: None,
                limit: 10,
            },
            &bound_owner,
        )
        .unwrap();
    match bound_resp {
        KernelResponse::SalienceScan { entries, .. } => {
            assert!(
                entries
                    .iter()
                    .any(|e| e.slug.as_str() == "daily/2026-12-15-private")
            );
        }
        other => panic!("unexpected: {other:?}"),
    }
}

#[test]
fn defect5_source_filter_rows_scanned_and_w1_honesty() {
    let remote = StandaloneKernel::open_remote_only().unwrap();
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();

    match remote
        .execute(KernelCommand::SalienceScan {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            slug_prefix: None,
            limit: 10,
        })
        .unwrap()
    {
        KernelResponse::SalienceScan { rows_scanned, .. } => {
            assert_eq!(
                rows_scanned, 2,
                "SalienceScan must count only authorized rows"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    match remote
        .execute(KernelCommand::EvaluateFacts {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            query_aliases: Vec::new(),
        })
        .unwrap()
    {
        KernelResponse::FactEvaluation(ev) => {
            assert_eq!(
                ev.rows_scanned, 3,
                "EvaluateFacts must count only authorized facts"
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    let local = StandaloneKernel::open_local().unwrap();
    let other_src = NonEmptyVec::singleton(SourceNamespace::new("other").unwrap());
    let local_filtered_scope = WireAccessScope {
        remote: false,
        exclude_private: false,
        source_filter: Some(other_src.clone()),
        ..WireAccessScope::default()
    };
    match local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: local_filtered_scope,
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(
                !rep.incomplete_reasons
                    .contains(&IncompleteReason::PolicyFailClosed),
                "local unmatched source_filter must report UnindexedSource, not PolicyFailClosed: {rep:?}"
            );
            assert!(
                rep.incomplete_reasons
                    .contains(&IncompleteReason::UnindexedSource),
                "W1: local empty unmatched source_filter must report UnindexedSource rather than fake Exact(0): {rep:?}"
            );
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(rep.rows_scanned, 0, "scanned.max(1) must be removed");
        }
        other => panic!("unexpected: {other:?}"),
    }

    let filtered_scope = WireAccessScope {
        source_filter: Some(other_src),
        ..WireAccessScope::default()
    };
    match remote
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: filtered_scope.clone(),
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(
                rep.incomplete_reasons
                    .contains(&IncompleteReason::PolicyFailClosed),
                "remote zero-visible-row source_filter must collapse to opaque PolicyFailClosed: {rep:?}"
            );
            assert!(
                !rep.incomplete_reasons
                    .contains(&IncompleteReason::UnindexedSource),
                "remote must never distinguish UnindexedSource from PolicyFailClosed: {rep:?}"
            );
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(rep.rows_scanned, 0, "scanned.max(1) must be removed");
        }
        other => panic!("unexpected: {other:?}"),
    }

    match remote
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: filtered_scope,
            as_of_us: as_of,
            universe: SafeText::new("interrupted_pagination").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert!(!rep.checkpoint_complete);
            assert_eq!(rep.rows_scanned, 0, "hardcoded 101 must be removed");
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Default proved_zero scans real non-qualifying rows honestly (rows_scanned=3, ExactZero locally;
    // remote fails closed with PolicyFailClosed while preserving rows_scanned and authorized entities),
    // and seeding an ExplicitlyFalsified row into proved_zero honestly returns count=Some(1) locally.
    let local_all = WireAccessScope {
        remote: false,
        exclude_private: false,
        ..WireAccessScope::default()
    };
    match local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: local_all.clone(),
            as_of_us: as_of,
            universe: SafeText::new("proved_zero").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(rep.complete);
            assert_eq!(rep.count_status, CountStatus::Exact);
            assert_eq!(rep.count, Some(0));
            assert_eq!(rep.rows_scanned, 3);
        }
        other => panic!("unexpected: {other:?}"),
    }
    match remote
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope::default(),
            as_of_us: as_of,
            universe: SafeText::new("proved_zero").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(
                rep.incomplete_reasons,
                vec![IncompleteReason::PolicyFailClosed]
            );
            assert_eq!(rep.rows_scanned, 3);
        }
        other => panic!("unexpected: {other:?}"),
    }

    let pz_honesty = StandaloneKernel::open_local().unwrap();
    pz_honesty
        .seed_universe_row(
            "proved_zero",
            gbrain_next_domain::AclRef(0),
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-seeded-unsigned").unwrap(),
            gbrain_next_domain::PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    match pz_honesty
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: local_all,
            as_of_us: as_of,
            universe: SafeText::new("proved_zero").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(rep.complete);
            assert_eq!(
                rep.count,
                Some(1),
                "proved_zero must not artificially filter ExplicitlyFalsified rows"
            );
            assert_eq!(rep.rows_scanned, 4);
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Seed an unauthorized private row at T_secret in complete_positive in "personal".
    // Verify: (a) local source_filter=["work"] with exclude_private=true ignores out-of-filter "personal"
    //             without PolicyFailClosed, while remote stays opaque PolicyFailClosed;
    //         (b) as_of_us before vs after T_secret yields identical policy_blocked and rows_scanned (no timestamp oracle).
    let oracle_kernel = StandaloneKernel::open_local().unwrap();
    let personal = SourceNamespace::new("personal").unwrap();
    let mut personal_priv = ChunkPolicyMeta::public_world(
        personal.clone(),
        PageSlug::new("daily/personal-secret").unwrap(),
    );
    personal_priv.is_private = true;
    let acl_personal_priv = oracle_kernel.seed_policy_entry(personal_priv).unwrap();
    let t_secret = TimestampUs::from_secs(1_765_750_000).unwrap();
    oracle_kernel
        .seed_universe_row(
            "complete_positive",
            acl_personal_priv,
            t_secret,
            SafeText::new("acct-personal-secret").unwrap(),
            gbrain_next_domain::PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    // Local query filtering strictly to "work" with exclude_private=true ignores out-of-filter "personal".
    let local_work_only = WireAccessScope {
        remote: false,
        exclude_private: true,
        source_filter: Some(gbrain_next_domain::NonEmptyVec::singleton(
            SourceNamespace::new("work").unwrap(),
        )),
        ..WireAccessScope::default()
    };
    match oracle_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: local_work_only,
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(
                rep.complete,
                "out-of-filter hidden row must not cause PolicyFailClosed locally"
            );
            assert_eq!(rep.rows_scanned, 4);
            assert_eq!(rep.count, Some(2));
        }
        other => panic!("unexpected: {other:?}"),
    }
    // Remote query filtering to "work" stays opaque PolicyFailClosed (zero mixed-visibility oracle).
    let remote_work_only = WireAccessScope {
        source_filter: Some(gbrain_next_domain::NonEmptyVec::singleton(
            SourceNamespace::new("work").unwrap(),
        )),
        ..WireAccessScope::default()
    };
    match oracle_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: remote_work_only,
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert_eq!(rep.count, None);
            assert_eq!(rep.rows_scanned, 4);
            assert_eq!(rep.qualifying_entity_ids.len(), 2);
            assert_eq!(
                rep.incomplete_reasons,
                vec![IncompleteReason::PolicyFailClosed]
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // Without source filter, private row is in scope: as_of before vs after T_secret must match
    // on complete/incomplete_reasons/rows_scanned (no timestamp oracle, no unauthorized row count).
    let before_rep = match oracle_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope::default(),
            as_of_us: TimestampUs::from_secs(1_765_749_999).unwrap(),
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(r) => r,
        other => panic!("unexpected: {other:?}"),
    };
    let after_rep = match oracle_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope::default(),
            as_of_us: TimestampUs::from_secs(1_765_750_001).unwrap(),
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(r) => r,
        other => panic!("unexpected: {other:?}"),
    };
    assert_eq!(before_rep.complete, after_rep.complete);
    assert!(!before_rep.complete);
    assert_eq!(before_rep.incomplete_reasons, after_rep.incomplete_reasons);
    assert_eq!(
        before_rep.rows_scanned, 4,
        "unauthorized private row must not inflate rows_scanned"
    );
    assert_eq!(
        after_rep.rows_scanned, 4,
        "unauthorized private row must not inflate rows_scanned"
    );
}

#[test]
fn defect6_standalone_register_vector_space_conflict() {
    use gbrain_next_domain::{VectorColumn, VectorElementType, VectorSpace};

    let local = StandaloneKernel::open_local().unwrap();
    let conflict_space = VectorSpace::new(
        "text_1536_f32",
        VectorColumn::ContentChunkEmbedding,
        "other-model",
        64,
        VectorElementType::F32,
    )
    .unwrap();
    let res = local.execute(KernelCommand::RegisterVectorSpace {
        space: conflict_space,
    });
    assert!(
        matches!(res, Err(KernelError::Conflict { .. })),
        "duplicate space_id with different descriptor must return Conflict, got: {res:?}"
    );
}

#[test]
fn defect7_standalone_protocol_cli_and_poison_health() {
    let server = StdioRpcServer::open_remote_only().unwrap();
    let input = [
        r#"{"jsonrpc":"2.0","id":null,"method":"ping","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"abi_info","arguments":null}}"#,
        r#"{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}"#,
    ]
    .join("\n")
        + "\n";
    let mut out = Vec::new();
    server
        .serve(BufReader::new(Cursor::new(input.as_bytes())), &mut out)
        .unwrap();
    let lines: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        lines.len(),
        3,
        "explicit id:null must produce a response, got: {lines:?}"
    );
    assert_eq!(lines[0]["id"], Value::Null);
    assert_eq!(lines[0]["result"], json!({}));
    assert_eq!(lines[1]["id"], json!(2));
    assert_eq!(lines[1]["result"]["isError"], json!(false));

    let bin = env!("CARGO_BIN_EXE_gbrain-next");
    let both = Command::new(bin)
        .args([
            "execute",
            "--json",
            r#"{"op":"abi_info","params":{}}"#,
            "--stdin",
        ])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(
        both.status.code(),
        Some(2),
        "--json + --stdin must fail with exit 2"
    );

    let mut oversized_child = Command::new(bin)
        .args(["execute", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = oversized_child.stdin.as_mut().unwrap();
        let big = vec![b'a'; gbrain_next_standalone::stdio_rpc::MAX_STDIO_LINE_BYTES + 128];
        let _ = stdin.write_all(&big);
    }
    let big_out = oversized_child.wait_with_output().unwrap();
    assert_eq!(
        big_out.status.code(),
        Some(2),
        "oversized --stdin must fail with exit 2"
    );
    assert!(
        String::from_utf8_lossy(&big_out.stderr).contains("limit"),
        "stderr should report size limit: {}",
        String::from_utf8_lossy(&big_out.stderr)
    );

    let poisoned_k = StandaloneKernel::open_local().unwrap();
    let panic_corr = match poisoned_k
        .execute_isolated::<_, ()>(false, || panic!("boom"))
        .unwrap_err()
    {
        KernelError::InternalInvariant { correlation_id, .. } => correlation_id,
        other => panic!("expected InternalInvariant, got: {other:?}"),
    };
    let env_p: WireEnvelope =
        serde_json::from_slice(&poisoned_k.execute_json("not-valid-json")).unwrap();
    assert!(
        matches!(
            env_p,
            WireEnvelope::Error(ref e)
                if !e.meta.engine_executed
                    && matches!(e.error, KernelError::KernelPoisoned { ref correlation_id } if correlation_id == &panic_corr)
        ),
        "poisoned kernel must return KernelPoisoned with engine_executed=false before JSON parse"
    );

    let closed_k = StandaloneKernel::open_local().unwrap();
    closed_k.close();
    let env_c: WireEnvelope =
        serde_json::from_slice(&closed_k.execute_json("not-valid-json")).unwrap();
    assert!(
        matches!(
            env_c,
            WireEnvelope::Error(ref e)
                if !e.meta.engine_executed
                    && e.mapping.side_effects == gbrain_next_domain::SideEffects::None
                    && matches!(
                        e.error,
                        KernelError::OwnerUnavailable {
                            reason: gbrain_next_domain::OwnerUnavailableReason::NotSent,
                            ..
                        }
                    )
        ),
        "closed kernel must return OwnerUnavailable(NotSent) with SideEffects::None and engine_executed=false"
    );

    // Invalid JSON on healthy kernel must also report engine_executed=false.
    let healthy_k = StandaloneKernel::open_local().unwrap();
    let env_bad_json: WireEnvelope =
        serde_json::from_slice(&healthy_k.execute_json("{invalid")).unwrap();
    assert!(matches!(
        env_bad_json,
        WireEnvelope::Error(ref e) if !e.meta.engine_executed
    ));
}

#[test]
fn pass1_bound_caller_exhaustive_set_and_stdio_hardening() {
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();

    // 1. execute_with_bound_caller / execute_json_with_bound_caller ALWAYS enforce RemoteOnly
    //    even on a LocalFull handle (rejecting remote=false and RegisterVectorSpace).
    let local = StandaloneKernel::open_local().unwrap();
    let unpriv = WireCallerAccess::default();
    let escalation_json = r#"{"op":"salience_scan","params":{"scope":{"remote":false,"exclude_private":false,"include_deleted":true},"as_of_us":1765800000000000,"limit":5}}"#;
    let esc_env: WireEnvelope =
        serde_json::from_slice(&local.execute_json_with_bound_caller(escalation_json, &unpriv))
            .unwrap();
    assert!(
        matches!(esc_env, WireEnvelope::Error(ref e) if matches!(e.error, KernelError::UnauthorizedScope { .. })),
        "execute_json_with_bound_caller on LocalFull must refuse remote=false: {esc_env:?}"
    );
    let reg_err = local.execute_with_bound_caller(
        KernelCommand::RegisterVectorSpace {
            space: VectorSpace::new(
                "bound-forbidden",
                VectorColumn::ContentChunkEmbedding,
                "m",
                128,
                VectorElementType::F32,
            )
            .unwrap(),
        },
        &unpriv,
    );
    assert!(
        matches!(reg_err, Err(KernelError::UnauthorizedScope { .. })),
        "execute_with_bound_caller must refuse RegisterVectorSpace on LocalFull"
    );

    // 2. ExhaustiveSetQuery: per-entity state reconciliation, isolated incomplete_extraction,
    //    soft-deleted rows ignored without PolicyFailClosed, and W1 empty source_filter honesty.
    let set_kernel = StandaloneKernel::open_local().unwrap();
    let pub_acl = set_kernel
        .seed_policy_entry(ChunkPolicyMeta::public_world(
            work.clone(),
            PageSlug::new("contracts/extra-pub").unwrap(),
        ))
        .unwrap();
    let mut deleted_meta = ChunkPolicyMeta::public_world(
        work.clone(),
        PageSlug::new("contracts/deleted-row").unwrap(),
    );
    deleted_meta.is_deleted = true;
    let deleted_acl = set_kernel.seed_policy_entry(deleted_meta).unwrap();

    // Seeding a soft-deleted row into complete_positive MUST NOT trigger PolicyFailClosed.
    set_kernel
        .seed_universe_row(
            "complete_positive",
            deleted_acl,
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-deleted-example").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    // Seeding into incomplete_extraction MUST NOT inflate complete_positive.
    set_kernel
        .seed_universe_row(
            "incomplete_extraction",
            pub_acl,
            TimestampUs::from_secs(1_765_700_050).unwrap(),
            SafeText::new("acct-extraction-only").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    // Contradicting ExplicitPositive for acct-acme-example (already ExplicitlyFalsified) reconciles
    // cleanly to Conflicting (count drops 2 -> 1, disjointness preserved).
    set_kernel
        .seed_universe_row(
            "complete_positive",
            pub_acl,
            TimestampUs::from_secs(1_765_700_200).unwrap(),
            SafeText::new("acct-acme-example").unwrap(),
            PredicateState::ExplicitPositive,
            None,
        )
        .unwrap();

    // Multi-row entity with MissingEvidence + ExplicitlyFalsified reconciles without disjointness error.
    set_kernel
        .seed_universe_row(
            "complete_positive",
            pub_acl,
            TimestampUs::from_secs(1_765_700_250).unwrap(),
            SafeText::new("acct-missing-sig-example").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    let resp = set_kernel
        .execute_with_bound_caller(
            KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope::default(),
                as_of_us: as_of,
                universe: SafeText::new("complete_positive").unwrap(),
            },
            &WireCallerAccess {
                identity: vec![alice.clone()],
                ..WireCallerAccess::default()
            },
        )
        .unwrap();
    match resp {
        KernelResponse::ExhaustiveSet(report) => {
            // Remote bound-caller query reconciles visible entities accurately while failing closed
            // on global completeness (PolicyFailClosed, independent of hidden-row presence).
            assert!(!report.complete);
            assert_eq!(report.count_status, CountStatus::Unknown);
            assert_eq!(report.count, None);
            assert_eq!(
                report.incomplete_reasons,
                vec![IncompleteReason::PolicyFailClosed]
            );
            assert_eq!(report.qualifying_entity_ids.len(), 2);
            assert!(
                !report
                    .qualifying_entity_ids
                    .iter()
                    .any(|e| e.as_str() == "acct-acme-example")
            );
            assert!(
                report
                    .conflicting_entity_ids
                    .iter()
                    .any(|e| e.as_str() == "acct-acme-example")
            );
            assert!(
                !report
                    .qualifying_entity_ids
                    .iter()
                    .any(|e| e.as_str() == "acct-extraction-only")
            );
            assert!(
                !report
                    .qualifying_entity_ids
                    .iter()
                    .any(|e| e.as_str() == "acct-deleted-example")
            );
        }
        other => panic!("expected ExhaustiveSet, got {other:?}"),
    }
    // Trusted local query on the same kernel proves soft-deleted row does NOT trigger PolicyFailClosed.
    match set_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(report) => {
            assert!(
                report.complete,
                "soft-deleted row must not cause PolicyFailClosed locally"
            );
            assert_eq!(report.count_status, CountStatus::Exact);
            assert_eq!(report.count, Some(2));
        }
        other => panic!("expected ExhaustiveSet, got {other:?}"),
    }

    // W1: remote unmatched source_filter MUST NOT claim complete Exact(0) and collapses to opaque PolicyFailClosed.
    let empty_filtered = set_kernel
        .execute_with_bound_caller(
            KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::singleton(
                        SourceNamespace::new("nonexistent-src").unwrap(),
                    )),
                    ..WireAccessScope::default()
                },
                as_of_us: as_of,
                universe: SafeText::new("proved_zero").unwrap(),
            },
            &WireCallerAccess {
                identity: vec![alice.clone()],
                ..WireCallerAccess::default()
            },
        )
        .unwrap();
    match empty_filtered {
        KernelResponse::ExhaustiveSet(report) => {
            assert!(!report.complete);
            assert_eq!(report.count_status, CountStatus::Unknown);
            assert_eq!(report.count, None);
            assert!(
                report
                    .incomplete_reasons
                    .contains(&IncompleteReason::PolicyFailClosed)
            );
            assert!(
                !report
                    .incomplete_reasons
                    .contains(&IncompleteReason::UnindexedSource)
            );
        }
        other => panic!("expected ExhaustiveSet, got {other:?}"),
    }

    // 3. seed_fact rejects duplicate FactId and supersession cycles.
    let dup_fact = FactRecord {
        id: FactId::new(1).unwrap(),
        entity_slug: None,
        claim: SafeText::new("duplicate id").unwrap(),
        supersedes: None,
        recorded_at: as_of,
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    assert!(matches!(
        set_kernel.seed_fact(pub_acl, dup_fact),
        Err(KernelError::Conflict { .. })
    ));

    let self_cycle_fact = FactRecord {
        id: FactId::new(777).unwrap(),
        entity_slug: None,
        claim: SafeText::new("cycle").unwrap(),
        supersedes: Some(FactId::new(777).unwrap()),
        recorded_at: as_of,
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    assert!(matches!(
        set_kernel.seed_fact(pub_acl, self_cycle_fact),
        Err(KernelError::InvalidArgument { .. })
    ));

    // 4. Re-entrant close() inside execute_isolated MUST NOT deadlock.
    let reentrant = StandaloneKernel::open_local().unwrap();
    reentrant
        .execute_isolated(false, || {
            reentrant.close();
            Ok(())
        })
        .unwrap();
    assert!(reentrant.is_closed());

    // 5. StdioRpcServer::open_remote_with_caller + gbrain/execute + invalid id + refusal counters.
    let server = StdioRpcServer::open_remote_with_caller(WireCallerAccess {
        identity: vec![alice],
        ..WireCallerAccess::default()
    })
    .unwrap();
    let before = NativeCounters::snapshot();
    let input = concat!(
        r#"{"jsonrpc":"1.0","id":{"bad":"obj"},"method":"ping"}"#,
        "
",
        r#"{"jsonrpc":"2.0","id":1,"method":"gbrain/execute","params":{"op":"ping","params":{"echo":"ok"}}}"#,
        "
",
        r#"{"jsonrpc":"2.0","id":2,"method":"gbrain/execute","params":{"op":"register_vector_space","params":{}}}"#,
        "
",
        r#"{"jsonrpc":"2.0","id":3,"method":"gbrain/execute","params":{"op":"salience_scan","params":{"scope":{"caller_access":{"owner":true}},"as_of_us":1765800000000000,"limit":5}}}"#,
        "
",
    );
    let mut out = Vec::new();
    server
        .serve(BufReader::new(Cursor::new(input.as_bytes())), &mut out)
        .unwrap();
    let lines: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(
        lines[0]["id"],
        Value::Null,
        "invalid id must never be echoed"
    );
    assert_eq!(lines[0]["error"]["code"], json!(-32600));
    assert_eq!(lines[1]["result"]["ok"], json!(true));
    assert_eq!(lines[1]["result"]["result"]["data"]["echo"], json!("ok"));
    assert_eq!(lines[2]["error"]["code"], json!(-32601));
    assert_eq!(lines[3]["error"]["code"], json!(-32001));
    let after = NativeCounters::snapshot();
    assert!(
        after.scope_refusals >= before.scope_refusals + 2,
        "stdio refusals must increment NativeCounters::scope_refusals"
    );
}

#[test]
fn pass2_defect8_exhaustive_set_multisource_deleted_and_remote_zero_oracle() {
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let local = StandaloneKernel::open_local().unwrap();

    // 8a. Local multi-source filter ["work", "unindexed"] MUST emit UnindexedSource (not fail open).
    let multi = NonEmptyVec::new(vec![
        SourceNamespace::new("work").unwrap(),
        SourceNamespace::new("unindexed").unwrap(),
    ])
    .unwrap();
    match local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                source_filter: Some(multi),
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(rep.rows_scanned, 4);
            assert!(
                rep.incomplete_reasons
                    .contains(&IncompleteReason::UnindexedSource)
            );
        }
        other => panic!("unexpected: {other:?}"),
    }

    // 8b. Local query on an indexed source whose rows are ALL soft-deleted MUST NOT emit false UnindexedSource.
    let archived = SourceNamespace::new("archived").unwrap();
    let mut del_meta = ChunkPolicyMeta::public_world(
        archived.clone(),
        PageSlug::new("contracts/del-only").unwrap(),
    );
    del_meta.is_deleted = true;
    let del_acl = local.seed_policy_entry(del_meta).unwrap();
    local
        .seed_universe_row(
            "complete_positive",
            del_acl,
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-del-only").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    match local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                include_deleted: false,
                source_filter: Some(NonEmptyVec::singleton(archived.clone())),
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap()
    {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(
                rep.complete && rep.count_status == CountStatus::Exact && rep.count == Some(0),
                "all-soft-deleted indexed source must report complete Exact(0) locally: {rep:?}"
            );
            assert_eq!(rep.incomplete_reasons, Vec::<IncompleteReason>::new());
        }
        other => panic!("unexpected: {other:?}"),
    }

    // 8c. Remote zero-oracle opacity: private-only, nonexistent, and all-soft-deleted sources
    //     MUST produce byte-identical PolicyFailClosed responses on both single-source and multi-source probes!
    let remote = StandaloneKernel::open_remote_only().unwrap();
    let personal = SourceNamespace::new("personal").unwrap();
    let mut priv_meta = ChunkPolicyMeta::public_world(
        personal.clone(),
        PageSlug::new("daily/personal-only").unwrap(),
    );
    priv_meta.is_private = true;
    let priv_acl = remote.seed_policy_entry(priv_meta).unwrap();
    remote
        .seed_universe_row(
            "complete_positive",
            priv_acl,
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-personal-only").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    let mut remote_del_meta = ChunkPolicyMeta::public_world(
        archived.clone(),
        PageSlug::new("contracts/remote-del").unwrap(),
    );
    remote_del_meta.is_deleted = true;
    let remote_del_acl = remote.seed_policy_entry(remote_del_meta).unwrap();
    remote
        .seed_universe_row(
            "complete_positive",
            remote_del_acl,
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-remote-del").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();

    let ghost = SourceNamespace::new("ghost").unwrap();
    let work = SourceNamespace::new("work").unwrap();

    // Single-source probes: [personal] == [ghost] == [archived]
    let probe_single = |src: SourceNamespace| -> Vec<u8> {
        let resp = remote
            .execute(KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::singleton(src)),
                    ..WireAccessScope::default()
                },
                as_of_us: as_of,
                universe: SafeText::new("complete_positive").unwrap(),
            })
            .unwrap();
        serde_json::to_vec(&resp).unwrap()
    };
    let s_priv = probe_single(personal.clone());
    let s_ghost = probe_single(ghost.clone());
    let s_del = probe_single(archived.clone());
    assert_eq!(
        s_priv, s_ghost,
        "remote single-source private vs absent oracle!"
    );
    assert_eq!(
        s_priv, s_del,
        "remote single-source private vs deleted oracle!"
    );

    // Multi-source probes: [work, personal] == [work, ghost] == [work, archived]
    let probe_multi = |second: SourceNamespace| -> Vec<u8> {
        let resp = remote
            .execute(KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::new(vec![work.clone(), second]).unwrap()),
                    ..WireAccessScope::default()
                },
                as_of_us: as_of,
                universe: SafeText::new("complete_positive").unwrap(),
            })
            .unwrap();
        serde_json::to_vec(&resp).unwrap()
    };
    let m_priv = probe_multi(personal);
    let m_ghost = probe_multi(ghost);
    let m_del = probe_multi(archived);
    assert_eq!(
        m_priv, m_ghost,
        "remote multi-source private vs absent oracle!"
    );
    assert_eq!(
        m_priv, m_del,
        "remote multi-source private vs deleted oracle!"
    );
}

#[test]
fn pass2_defect9_single_in_flight_guard_never_emits_not_sent_with_engine_executed() {
    let big_payload = format!(
        r#"{{"op":"ping","params":{{"echo":"{}"}}}}"#,
        "x".repeat(400_000)
    );
    let mut saw_success = false;
    let mut saw_clean_not_sent = false;
    for i in 0..80_u64 {
        let kernel = Arc::new(StandaloneKernel::open_local().unwrap());
        let barrier = Arc::new(Barrier::new(2));
        let k2 = Arc::clone(&kernel);
        let b2 = Arc::clone(&barrier);
        let delay_us = (i % 10) * 50;
        let closer = std::thread::spawn(move || {
            b2.wait();
            if delay_us > 0 {
                std::thread::sleep(std::time::Duration::from_micros(delay_us));
            }
            k2.close();
        });
        barrier.wait();
        let bytes = kernel.execute_json(&big_payload);
        closer.join().unwrap();
        let env: WireEnvelope = serde_json::from_slice(&bytes).unwrap();
        match env {
            WireEnvelope::Success(s) => {
                assert!(s.meta.engine_executed);
                saw_success = true;
            }
            WireEnvelope::Error(e) => {
                assert!(
                    matches!(
                        e.error,
                        KernelError::OwnerUnavailable {
                            reason: OwnerUnavailableReason::NotSent,
                            ..
                        }
                    ),
                    "unexpected error during concurrent close: {e:?}"
                );
                assert!(
                    !e.meta.engine_executed,
                    "OwnerUnavailable(NotSent) MUST NEVER report engine_executed=true: {e:?}"
                );
                saw_clean_not_sent = true;
            }
        }
    }
    assert!(
        saw_success || saw_clean_not_sent,
        "concurrent close stress loop must exercise at least one valid outcome"
    );
}

#[test]
fn redteam1_and_4_temporal_as_of_cutoff_and_concurrent_reentrant_close() {
    let as_of_past = TimestampUs::from_secs(1_700_000_000).unwrap();
    let future_ts = TimestampUs::from_secs(1_800_000_000).unwrap();
    let past_src = SourceNamespace::new("past-work").unwrap();
    let future_only = SourceNamespace::new("future-only").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();

    // Red Team #1: future hidden/private rows MUST NOT pollute historical as_of_us completeness,
    // and future authorized rows MUST NOT inflate visible_per_source or rows_scanned.
    let kernel = StandaloneKernel::open_remote_only().unwrap();
    let pub_past_acl = kernel
        .seed_policy_entry(ChunkPolicyMeta::public_world(
            past_src.clone(),
            PageSlug::new("past-work/past").unwrap(),
        ))
        .unwrap();
    let mut priv_future_meta = ChunkPolicyMeta::public_world(
        past_src.clone(),
        PageSlug::new("past-work/future-secret").unwrap(),
    );
    priv_future_meta.is_private = true;
    let priv_future_acl = kernel.seed_policy_entry(priv_future_meta).unwrap();

    let future_only_acl = kernel
        .seed_policy_entry(ChunkPolicyMeta::public_world(
            future_only.clone(),
            PageSlug::new("future/item").unwrap(),
        ))
        .unwrap();

    kernel
        .seed_universe_row(
            "complete_positive",
            pub_past_acl,
            as_of_past,
            SafeText::new("entity-past").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    // Hidden row recorded AFTER as_of_past in the same source.
    kernel
        .seed_universe_row(
            "complete_positive",
            priv_future_acl,
            future_ts,
            SafeText::new("entity-future-secret").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    // Authorized row recorded AFTER as_of_past in future-only source (zero rows <= as_of_past).
    kernel
        .seed_universe_row(
            "complete_positive",
            future_only_acl,
            future_ts,
            SafeText::new("entity-future-pub").unwrap(),
            PredicateState::ExplicitPositive,
            None,
        )
        .unwrap();

    let alice_caller = WireCallerAccess {
        identity: vec![alice],
        ..WireCallerAccess::default()
    };
    // Anti-timestamp-oracle: an unauthorized private row in the same queried source MUST keep
    // complete/incomplete_reasons/rows_scanned byte-identical before vs after future_ts so a
    // caller cannot binary-search as_of_us to discover the hidden row's recorded_at timestamp.
    let past_out = kernel
        .execute_with_bound_caller(
            KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::singleton(past_src.clone())),
                    ..WireAccessScope::default()
                },
                as_of_us: as_of_past,
                universe: SafeText::new("complete_positive").unwrap(),
            },
            &alice_caller,
        )
        .unwrap();
    let after_out = kernel
        .execute_with_bound_caller(
            KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::singleton(past_src)),
                    ..WireAccessScope::default()
                },
                as_of_us: future_ts,
                universe: SafeText::new("complete_positive").unwrap(),
            },
            &alice_caller,
        )
        .unwrap();
    assert_eq!(
        serde_json::to_vec(&past_out).unwrap(),
        serde_json::to_vec(&after_out).unwrap(),
        "before vs after future hidden row must remain byte-identical (no timestamp oracle)"
    );
    let KernelResponse::ExhaustiveSet(past_report) = past_out else {
        panic!("expected ExhaustiveSet");
    };
    assert!(
        !past_report.complete
            && past_report.rows_scanned == 1
            && past_report.incomplete_reasons == vec![IncompleteReason::PolicyFailClosed],
        "unauthorized row in queried source must fail closed without leaking count: {past_report:?}"
    );

    // Remote probe of future-only source at as_of_past must see 0 visible rows -> opaque PolicyFailClosed
    // with rows_scanned == 0 (never leaking future authorized rows).
    let future_out = kernel
        .execute_with_bound_caller(
            KernelCommand::ExhaustiveSetQuery {
                scope: WireAccessScope {
                    source_filter: Some(NonEmptyVec::singleton(future_only.clone())),
                    ..WireAccessScope::default()
                },
                as_of_us: as_of_past,
                universe: SafeText::new("complete_positive").unwrap(),
            },
            &alice_caller,
        )
        .unwrap();
    let KernelResponse::ExhaustiveSet(future_report) = future_out else {
        panic!("expected ExhaustiveSet");
    };
    assert!(
        !future_report.complete
            && future_report.rows_scanned == 0
            && future_report.incomplete_reasons == vec![IncompleteReason::PolicyFailClosed],
        "remote future-only source at as_of_past must fail closed with 0 rows_scanned: {future_report:?}"
    );

    // Local probe of the same future-only source at as_of_past sees Exact(0) with rows_scanned == 0
    // (indexed source, zero rows at as_of_past — not false UnindexedSource).
    let local_kernel = StandaloneKernel::open_local().unwrap();
    let local_future_acl = local_kernel
        .seed_policy_entry(ChunkPolicyMeta::public_world(
            future_only.clone(),
            PageSlug::new("future/local").unwrap(),
        ))
        .unwrap();
    local_kernel
        .seed_universe_row(
            "complete_positive",
            local_future_acl,
            future_ts,
            SafeText::new("entity-future-local").unwrap(),
            PredicateState::ExplicitPositive,
            None,
        )
        .unwrap();
    let local_out = local_kernel
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                source_filter: Some(NonEmptyVec::singleton(future_only)),
                ..WireAccessScope::default()
            },
            as_of_us: as_of_past,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap();
    let KernelResponse::ExhaustiveSet(local_report) = local_out else {
        panic!("expected ExhaustiveSet");
    };
    assert!(
        local_report.complete && local_report.count == Some(0) && local_report.rows_scanned == 0,
        "local indexed source with only post-as_of_us rows must report Exact(0) and rows_scanned=0: {local_report:?}"
    );

    // Red Team #4: two concurrent threads holding in-flight guards both calling close() re-entrantly
    // must complete cleanly without mutual deadlock.
    let shared = Arc::new(StandaloneKernel::open_local().unwrap());
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let k = Arc::clone(&shared);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            k.execute_isolated(false, || {
                b.wait();
                k.close();
                Ok(())
            })
            .unwrap();
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
    assert!(shared.is_closed());
}

#[test]
fn adv1_live_serde_deny_unknown_fields_and_evaluate_facts_as_of_rows_scanned() {
    // Adversarial-native #1 live E2E proof: sending a prefixed API key or Bearer token as an
    // unknown JSON field hits serde #[serde(deny_unknown_fields)], which wraps the field name in
    // backticks inside err.to_string() before passing into safe_redact_inert.
    let kernel = StandaloneKernel::open_remote_only().unwrap();
    let payloads = [
        (
            r#"{"op":"ping","params":{"echo":"ok","sk-liveleak1234567890":1}}"#,
            "liveleak1234567890",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer live_bearer_leak99":1}}"#,
            "live_bearer_leak99",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer `live_bearer_bt`":1}}"#,
            "live_bearer_bt",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Authorization: Basic `live_basic_bt`":1}}"#,
            "live_basic_bt",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","password=`live_kv_bt`":1}}"#,
            "live_kv_bt",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer |live_bearer_pipe":1}}"#,
            "live_bearer_pipe",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","<h>Bearer live_bearer_gt</h>":1}}"#,
            "live_bearer_gt",
        ),
        (r#"{"op":"Bearer `live_var_bt`"}"#, "live_var_bt"),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer => live_bearer_hr_01":1}}"#,
            "live_bearer_hr_01",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Authorization: Basic=> live_basic_hr_02":1}}"#,
            "live_basic_hr_02",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer \\\\`live_esc2_bt\\\\`":1}}"#,
            "live_esc2_bt",
        ),
        (
            r#"{"op":"ping","params":{"echo":"ok","Bearer 1|LiveSanctumSecret99":1}}"#,
            "LiveSanctumSecret99",
        ),
    ];
    for (payload, secret) in payloads {
        let resp_bytes = kernel.execute_json(payload);
        let resp_str = String::from_utf8(resp_bytes).unwrap();
        assert!(
            !resp_str.contains(secret),
            "live serde_json deny_unknown_fields error leaked {secret:?}: {resp_str}"
        );
    }

    // Pass 2 red-team #3: EvaluateFacts at historical as_of_us=0 must not count future facts in rows_scanned.
    let local = StandaloneKernel::open_local().unwrap();
    let eval_out = local
        .execute(KernelCommand::EvaluateFacts {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                ..WireAccessScope::default()
            },
            as_of_us: TimestampUs::new(0).unwrap(),
            query_aliases: Vec::new(),
        })
        .unwrap();
    let KernelResponse::FactEvaluation(res) = eval_out else {
        panic!("expected FactEvaluation");
    };
    assert_eq!(res.active_facts.len(), 0);
    assert_eq!(
        res.rows_scanned, 0,
        "historical EvaluateFacts at as_of_us=0 must not count future facts in rows_scanned"
    );
}

#[test]
fn round1_panic_hook_stderr_suppression_and_non_isolated_passthrough() {
    if let Ok(mode) = std::env::var("GBRAIN_NEXT_PANIC_STDERR_MODE") {
        let local = StandaloneKernel::open_local().unwrap();
        if mode == "isolated" {
            let secret_payload = format!(
                "isolated boom {}://{}:{}@db.example:5432/prod Bearer {}-{}",
                "postgres", "admin", "PanicUrlPass0001", "tok", "panic0001"
            );
            let err = local
                .execute_isolated::<_, ()>(false, || {
                    panic!("{secret_payload}");
                })
                .unwrap_err();
            assert!(matches!(err, KernelError::InternalInvariant { .. }));
            return;
        }
        if mode == "non_isolated" {
            // Trigger one-time hook installation via execute_isolated, then panic outside it.
            let _ = local.execute_isolated(false, || Ok(()));
            let _ = std::panic::catch_unwind(|| {
                panic!("non-isolated-marker-ok");
            });
            return;
        }
    }

    let exe = std::env::current_exe().expect("current test binary path");

    // 1. Panicking inside execute_isolated MUST NOT print raw credentials to stderr.
    let isolated_out = Command::new(&exe)
        .args([
            "--exact",
            "round1_panic_hook_stderr_suppression_and_non_isolated_passthrough",
            "--nocapture",
        ])
        .env("GBRAIN_NEXT_PANIC_STDERR_MODE", "isolated")
        .output()
        .expect("spawn isolated panic child");
    assert!(
        isolated_out.status.success(),
        "isolated panic child failed: stderr={}",
        String::from_utf8_lossy(&isolated_out.stderr)
    );
    let isolated_stderr = String::from_utf8_lossy(&isolated_out.stderr);
    for forbidden in [
        "PanicUrlPass0001",
        "tok-panic0001",
        "admin:PanicUrlPass0001",
    ] {
        assert!(
            !isolated_stderr.contains(forbidden),
            "execute_isolated leaked raw secret {forbidden:?} to stderr: {isolated_stderr:?}"
        );
    }

    // 2. Non-isolated panics outside execute_isolated MUST still chain to the previous hook.
    let passthrough_out = Command::new(&exe)
        .args([
            "--exact",
            "round1_panic_hook_stderr_suppression_and_non_isolated_passthrough",
            "--nocapture",
        ])
        .env("GBRAIN_NEXT_PANIC_STDERR_MODE", "non_isolated")
        .output()
        .expect("spawn non-isolated panic child");
    assert!(
        passthrough_out.status.success(),
        "non-isolated panic child failed: stderr={}",
        String::from_utf8_lossy(&passthrough_out.stderr)
    );
    let passthrough_stderr = String::from_utf8_lossy(&passthrough_out.stderr);
    assert!(
        passthrough_stderr.contains("non-isolated-marker-ok"),
        "previous panic hook must remain active outside execute_isolated: {passthrough_stderr:?}"
    );
}

#[test]
fn round1_mixed_visibility_remote_completeness_zero_oracle() {
    let as_of = TimestampUs::from_secs(1_765_800_000).unwrap();
    let work = SourceNamespace::new("work").unwrap();
    let work_scope = WireAccessScope {
        source_filter: Some(NonEmptyVec::singleton(work.clone())),
        ..WireAccessScope::default()
    };

    // World A: default complete_positive in source "work" (4 public rows, 0 private rows).
    let world_a = StandaloneKernel::open_remote_only().unwrap();
    let resp_a = world_a
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: work_scope.clone(),
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap();
    let bytes_a = serde_json::to_vec(&resp_a).unwrap();

    // World B: same source "work" after seeding BOTH a past private row and a future private row.
    let world_b = StandaloneKernel::open_remote_only().unwrap();
    let mut priv_meta = ChunkPolicyMeta::public_world(
        work.clone(),
        PageSlug::new("contracts/private-work-deal").unwrap(),
    );
    priv_meta.is_private = true;
    let priv_acl = world_b.seed_policy_entry(priv_meta).unwrap();
    world_b
        .seed_universe_row(
            "complete_positive",
            priv_acl,
            TimestampUs::from_secs(1_765_700_000).unwrap(),
            SafeText::new("acct-private-past").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    world_b
        .seed_universe_row(
            "complete_positive",
            priv_acl,
            TimestampUs::from_secs(1_765_900_000).unwrap(),
            SafeText::new("acct-private-future").unwrap(),
            PredicateState::ExplicitlyFalsified,
            None,
        )
        .unwrap();
    let resp_b = world_b
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: work_scope,
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap();
    let bytes_b = serde_json::to_vec(&resp_b).unwrap();

    assert_eq!(
        bytes_a, bytes_b,
        "remote ExhaustiveSetQuery on mixed-visibility source must be byte-identical with 0 vs 2 hidden rows"
    );
    match resp_a {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(!rep.complete);
            assert_eq!(rep.count_status, CountStatus::Unknown);
            assert_eq!(rep.count, None);
            assert_eq!(
                rep.incomplete_reasons,
                vec![IncompleteReason::PolicyFailClosed]
            );
            assert_eq!(rep.rows_scanned, 4);
            assert_eq!(rep.qualifying_entity_ids.len(), 2);
        }
        other => panic!("expected ExhaustiveSet, got {other:?}"),
    }

    // Positive control: trusted local handle with exclude_private=false still proves Exact(2).
    let local = StandaloneKernel::open_local().unwrap();
    let local_resp = local
        .execute(KernelCommand::ExhaustiveSetQuery {
            scope: WireAccessScope {
                remote: false,
                exclude_private: false,
                source_filter: Some(NonEmptyVec::singleton(work)),
                ..WireAccessScope::default()
            },
            as_of_us: as_of,
            universe: SafeText::new("complete_positive").unwrap(),
        })
        .unwrap();
    match local_resp {
        KernelResponse::ExhaustiveSet(rep) => {
            assert!(rep.complete);
            assert_eq!(rep.count_status, CountStatus::Exact);
            assert_eq!(rep.count, Some(2));
            assert_eq!(rep.incomplete_reasons, Vec::<IncompleteReason>::new());
        }
        other => panic!("expected ExhaustiveSet, got {other:?}"),
    }
}
