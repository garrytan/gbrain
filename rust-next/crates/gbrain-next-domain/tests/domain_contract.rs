//! Comprehensive Layer-1 contract verification tests for `gbrain-next-domain`:
//! - Golden `schemars` FNV-1a digest & single-field drift detection
//! - `deny_unknown_fields` & fail-closed serde defaults
//! - Simplified fail-closed `CallerAccess` (`labelled_only`, >64 principals,
//!   multi-audience intersection, `folder_coverage`, lineage, `owner_reads_restricted`, no-existence-oracle)
//! - Canonical `error-registry.ts` codes/classes/exit semantics (`timeout=124`, `invalid_params=2`,
//!   `outcome_unknown=unavailable`, separate `rust_next_store_corrupt`)
//! - W1 native `AtomicU64` counters, W32 UTF-8 byte-order ties, W186 Unicode alias normalization & collisions
//! - Multi-space `VectorSpace` (1536 & 1024 dim), TIM-37, salience decay, DAG/withdrawal/NULL valid-time
//! - Two-axis completeness & four-valued predicates (KNOWLEDGE-280647 v1 / HARN-1)

use gbrain_next_domain::{
    AccessScope, AggregateCount, AliasResolution, AliasTable, AudienceEntry, CallerAccess,
    ChunkPolicyMeta, CompletenessAxes, CompletenessReport, CountStatus,
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, ErrorClass, FactId, FactRecord, FactWithdrawal,
    FolderCoverage, GroundedEvidence, HandleTrustCeiling, IncompleteReason, KernelCommand,
    KernelError, LocalAuthority, MAX_SAFE_INT, MemberId, NativeCounters, NonEmptyVec,
    OwnerUnavailableReason, PageId, PageReaders, PageSlug, PolicyCaps, PolicySetTable,
    PredicateState, Principal, QualifiedRuleId, RecencyDecayConfig, RemoteExecutionGuard,
    RemotePolicy, RemoteScope, RequestId, SafeText, SafeU64, ScopedView, SideEffects,
    SourceNamespace, TimeoutReason, TimestampUs, TxToken, UnitWeight, VectorColumn,
    VectorElementType, VectorSpace, WireAccessScope, WireCallerAccess, canonical_wire_schema_json,
    canonicalize_json, check_withdrawal_fence, compare_timestamp_tie_bytes, compute_salience_score,
    default_recency_decay_map, exact_cosine_f64, fnv1a_64_hex, inert_text, is_valid_at,
    normalize_alias, normalize_claim_fingerprint, redact_secrets_and_urls, resolve_active_facts,
    resolve_active_facts_with_chain, should_exclude_briefing, validate_supersession_dag,
    wire_schema_fingerprint,
};

#[test]
fn golden_schemars_digest_and_drift_detection() {
    let live = wire_schema_fingerprint();
    assert_eq!(live.len(), 16);
    assert_eq!(
        live, EXPECTED_SCHEMA_FINGERPRINT_FNV1A,
        "wire schema changed without updating pinned EXPECTED_SCHEMA_FINGERPRINT_FNV1A"
    );

    let schema_json = canonical_wire_schema_json();
    assert_eq!(fnv1a_64_hex(schema_json.as_bytes()), live);

    // Mutating a single wire field name must immediately change the FNV-1a digest.
    let drifted = schema_json.replacen("\"labelled_only\"", "\"labelledOnly\"", 1);
    assert_ne!(
        drifted, schema_json,
        "labelled_only must appear in wire schema"
    );
    let drifted_val: serde_json::Value = serde_json::from_str(&drifted).expect("valid json");
    let drifted_canon = canonicalize_json(&drifted_val);
    assert_ne!(
        fnv1a_64_hex(drifted_canon.as_bytes()),
        EXPECTED_SCHEMA_FINGERPRINT_FNV1A,
        "single-field rename must fail schema fingerprint handshake"
    );
}

#[test]
fn deny_unknown_fields_and_fail_closed_serde_defaults() {
    // Omitted remote => true, omitted exclude_private => true, omitted include_deleted => false.
    let wire_scope: WireAccessScope = serde_json::from_str("{}").expect("empty scope parses");
    assert!(wire_scope.remote);
    assert!(wire_scope.exclude_private);
    assert!(!wire_scope.include_deleted);

    let wire_caller: WireCallerAccess = serde_json::from_str("{}").expect("empty caller parses");
    assert!(!wire_caller.owner);
    assert!(!wire_caller.lineage);
    assert!(!wire_caller.owner_reads_restricted);
    assert!(!wire_caller.labelled_only);
    assert!(wire_caller.remote_policy.is_none());

    // Unknown camelCase fields MUST be rejected at deserialization.
    let bad_scope =
        serde_json::from_str::<WireAccessScope>(r#"{"remote":true,"excludePrivate":false}"#);
    assert!(
        bad_scope.is_err(),
        "unknown camelCase field excludePrivate must be rejected"
    );

    let bad_caller = serde_json::from_str::<WireCallerAccess>(r#"{"labelledOnly":true}"#);
    assert!(
        bad_caller.is_err(),
        "unknown camelCase field labelledOnly must be rejected"
    );

    let bad_cmd = serde_json::from_str::<KernelCommand>(
        r#"{"op":"ping","params":{"echo":"ok","extra_field":1}}"#,
    );
    assert!(bad_cmd.is_err(), "unknown command param must be rejected");
}

#[test]
fn canonical_error_registry_codes_classes_and_exits() {
    let timeout = KernelError::Timeout {
        reason: TimeoutReason::NotStarted,
        message: "queued past deadline".to_owned(),
    }
    .error_mapping();
    assert_eq!(timeout.code, "timeout");
    assert_eq!(timeout.reason.as_deref(), Some("not_started"));
    assert_eq!(timeout.class, ErrorClass::Retryable);
    assert!(timeout.retryable);
    assert_eq!(timeout.exit_code, 124);

    let invalid = KernelError::invalid_argument("limit", "out of range").error_mapping();
    assert_eq!(invalid.code, "invalid_params");
    assert_eq!(invalid.class, ErrorClass::Caller);
    assert!(!invalid.retryable);
    assert_eq!(invalid.exit_code, 2);

    let overflow = KernelError::safe_integer_overflow("id", MAX_SAFE_INT + 1).error_mapping();
    assert_eq!(overflow.code, "invalid_params");
    assert_eq!(overflow.exit_code, 2);

    let outcome_unknown = KernelError::OwnerUnavailable {
        reason: OwnerUnavailableReason::OutcomeUnknown,
        message: "owner exited mid-write".to_owned(),
    }
    .error_mapping();
    assert_eq!(outcome_unknown.code, "owner_unavailable");
    assert_eq!(outcome_unknown.reason.as_deref(), Some("outcome_unknown"));
    assert_eq!(outcome_unknown.class, ErrorClass::Unavailable);
    assert!(!outcome_unknown.retryable);
    assert_eq!(outcome_unknown.side_effects, SideEffects::Unknown);
    assert_eq!(outcome_unknown.max_retries, 0);

    let not_sent = KernelError::OwnerUnavailable {
        reason: OwnerUnavailableReason::NotSent,
        message: "owner unreachable".to_owned(),
    }
    .error_mapping();
    assert_eq!(not_sent.class, ErrorClass::Retryable);
    assert!(not_sent.retryable);

    let store_corrupt = KernelError::StoreCorrupt {
        message: "crc32c mismatch".to_owned(),
    }
    .error_mapping();
    assert_eq!(store_corrupt.code, "rust_next_store_corrupt");
    assert_eq!(store_corrupt.class, ErrorClass::HostOnly);

    let index_corrupt = KernelError::IndexCorrupt {
        message: "manifest mismatch".to_owned(),
    }
    .error_mapping();
    assert_eq!(index_corrupt.code, "rust_next_index_corrupt");
    assert_ne!(store_corrupt.code, index_corrupt.code);

    let tx_aborted = KernelError::TransactionAborted {
        message: "aborted".to_owned(),
    }
    .error_mapping();
    assert_eq!(tx_aborted.code, "invalid_params");
    assert_eq!(tx_aborted.sqlstate.as_deref(), Some("25P02"));
}

#[test]
fn t2_simplified_caller_access_fail_closed_lattice() {
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let bob = Principal::parse_strict("member:bob-example").unwrap();
    let charlie = Principal::parse_strict("member:charlie-example").unwrap();
    let team_a = Principal::parse_strict("group:team-a").unwrap();
    let rule_eng = QualifiedRuleId::new("work:eng-only").unwrap();

    // Verify every retained WireCallerAccess & RemotePolicy field round-trips cleanly.
    let full_wire = WireCallerAccess {
        identity: vec![alice.clone(), team_a.clone()],
        audience: Some(vec![
            AudienceEntry::Principal(alice.clone()),
            AudienceEntry::Principal(bob.clone()),
        ]),
        audience_identities: vec![vec![alice.clone()], vec![bob.clone()]],
        satisfied_rule_ids: vec![rule_eng.clone()],
        folder_coverage: vec![FolderCoverage {
            source_id: SafeText::new("work").unwrap(),
            prefix: SafeText::new("pending/").unwrap(),
        }],
        private_readable_sources: vec![work.clone()],
        private_fact_sources: vec![work.clone()],
        owner: false,
        lineage: false,
        owner_reads_restricted: false,
        labelled_only: true,
        apply_remote_read_policy: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("owner-example").unwrap()),
            owner_reads_restricted: false,
            members_read_lineage: true,
            enforce_bound_caller: true,
            serves_unknown: false,
        }),
    };
    let rt_json = serde_json::to_string(&full_wire).unwrap();
    let parsed_wire: WireCallerAccess = serde_json::from_str(&rt_json).unwrap();
    assert_eq!(parsed_wire, full_wire);
    // Multi-audience + labelled_only MUST empty private_readable_sources & private_fact_sources.
    let normalized = CallerAccess::from_wire(parsed_wire).unwrap();
    assert_eq!(
        normalized.private_readable_sources,
        Vec::<SourceNamespace>::new()
    );
    assert_eq!(
        normalized.private_fact_sources,
        Vec::<SourceNamespace>::new()
    );

    // 1. owner + labelled_only is illegal and must fail closed.
    let illegal_owner_labelled = WireCallerAccess {
        identity: vec![alice.clone()],
        owner: true,
        labelled_only: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    assert!(matches!(
        CallerAccess::from_wire(illegal_owner_labelled),
        Err(KernelError::UnauthorizedScope { .. })
    ));

    // 2. Build PolicySetTable testing labelled_only, >64 principals,
    //    multi-audience intersection, folder_coverage, owner_only, and owner_reads_restricted.
    let mut table = PolicySetTable::new();
    let acl_unlabelled = table
        .intern(ChunkPolicyMeta::public_world(
            work.clone(),
            PageSlug::new("notes/general").unwrap(),
        ))
        .unwrap();

    let mut labelled_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("projects/alpha").unwrap());
    labelled_meta.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    let acl_labelled_for_alice = table.intern(labelled_meta).unwrap();

    let mut private_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("daily/private-note").unwrap());
    private_meta.is_private = true;
    let acl_private = table.intern(private_meta).unwrap();

    // >64 principals ACL test (100 distinct principals — proves zero 64-bit mask truncation).
    let mut many_principals = Vec::with_capacity(100);
    for i in 0..100_u32 {
        many_principals.push(Principal::parse_strict(format!("member:user-{i:03}")).unwrap());
    }
    let mut large_acl_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("org/all-hands").unwrap());
    large_acl_meta.page_readers = PageReaders::AllowList(many_principals);
    let acl_100 = table.intern(large_acl_meta).unwrap();

    let mut pending_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("narrowing/secret-doc").unwrap());
    pending_meta.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    let acl_pending = table.intern(pending_meta).unwrap();

    let mut bob_member_page = ChunkPolicyMeta::public_world(
        work.clone(),
        PageSlug::new("memory/members/bob-example").unwrap(),
    );
    bob_member_page.page_readers = PageReaders::AllowList(vec![bob.clone()]);
    let acl_bob_member_page = table.intern(bob_member_page).unwrap();

    let mut owner_only_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("vault/owner-only").unwrap());
    owner_only_meta.owner_only = true;
    let acl_owner_only = table.intern(owner_only_meta).unwrap();

    // labelled_only caller: hides unlabelled page, allows page naming alice.
    let labelled_scope = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice.clone()],
            labelled_only: true,
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly)
    .unwrap();
    assert!(!table.allows(acl_unlabelled, &labelled_scope));
    assert!(table.allows(acl_labelled_for_alice, &labelled_scope));
    assert!(
        !table.allows(acl_private, &labelled_scope),
        "remote privacy is unconditionally enforced in M0"
    );

    // >64-principal test: user-099 allowed, user-100 denied.
    let user99 = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:user-099").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    let user100 = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:user-100").unwrap()],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows(acl_100, &user99));
    assert!(!table.allows(acl_100, &user100));

    // Multi-audience intersection: [alice, charlie] fails because charlie is not in readable_by.
    let multi_aud = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Principal(charlie.clone()),
            ]),
            audience_identities: vec![vec![alice.clone()], vec![charlie]],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps {
            audiences: true,
            ..PolicyCaps::default()
        },
    );
    assert!(!table.allows(acl_labelled_for_alice, &multi_aud));

    // Pending folder_coverage hides matching prefix even when caller is in readable_by.
    let pending_scope = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            folder_coverage: vec![FolderCoverage {
                source_id: SafeText::new("work").unwrap(),
                prefix: SafeText::new("narrowing/").unwrap(),
            }],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps {
            pending_coverage: true,
            ..PolicyCaps::default()
        },
    );
    assert!(!table.allows(acl_pending, &pending_scope));
    assert!(table.allows(acl_labelled_for_alice, &pending_scope));

    // Owner with explicit remote_policy + owner_reads_restricted reads owner_only, private, & non-member pages,
    // but STILL cannot read another member's own memory/members/bob-example.
    let owner_scope = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![Principal::parse_strict("member:owner-example").unwrap()],
            owner: true,
            lineage: true,
            owner_reads_restricted: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(MemberId::new("owner-example").unwrap()),
                owner_reads_restricted: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows(acl_owner_only, &owner_scope));
    assert!(table.allows(acl_private, &owner_scope));
    assert!(table.allows(acl_labelled_for_alice, &owner_scope));
    assert!(!table.allows(acl_bob_member_page, &owner_scope));

    // ScopedView only yields authorized records; RemoteExecutionGuard authorizes RemoteScope cleanly.
    let guard = RemoteExecutionGuard::new();
    let remote_checked = guard.authorize(RemoteScope::new(
        CallerAccess::fail_closed_remote(),
        Some(NonEmptyVec::singleton(work)),
        PolicyCaps::default(),
    ));
    let view = ScopedView::new(
        &table,
        vec![(acl_unlabelled, "public-doc"), (acl_private, "private-doc")],
    );
    let visible: Vec<&&str> = view.iter_authorized(&remote_checked).collect();
    assert_eq!(visible, vec![&"public-doc"]);

    // RemoteOnly handle refuses remote=false; LocalFull accepts it.
    let claim_local = WireAccessScope {
        remote: false,
        exclude_private: false,
        include_deleted: true,
        ..WireAccessScope::default()
    };
    assert!(matches!(
        claim_local
            .clone()
            .into_access_scope(HandleTrustCeiling::RemoteOnly),
        Err(KernelError::UnauthorizedScope { .. })
    ));
    let local_ok = claim_local
        .into_access_scope(HandleTrustCeiling::LocalFull)
        .unwrap();
    assert!(!local_ok.is_remote());
    assert!(table.allows(acl_private, &local_ok));

    // takes_holders_allow_list refused with engine_capability_missing.
    let takes_req = WireAccessScope {
        takes_holders_allow_list: Some(vec![SafeText::new("alice-example").unwrap()]),
        ..WireAccessScope::default()
    };
    assert!(matches!(
        takes_req.into_access_scope(HandleTrustCeiling::LocalFull),
        Err(KernelError::CapabilityUnsupported { ref capability, .. }) if capability == "takes"
    ));

    // LocalAuthority positive control.
    assert!(LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).is_ok());
    assert!(LocalAuthority::from_ceiling(HandleTrustCeiling::RemoteOnly).is_err());
}

#[test]
fn w32_byte_order_ties_and_w186_unicode_alias_normalization() {
    // W32: deterministic UTF-8 byte ordering immune to en_US/ICU collation.
    let ts = TimestampUs::from_secs(1_765_700_000).unwrap();
    let mut keys = vec!["éclairs", "ab", "alpha", "a-b", "_underscore", "Zebra"];
    keys.sort_by(|a, b| compare_timestamp_tie_bytes(ts, a, ts, b));
    assert_eq!(
        keys,
        vec!["Zebra", "_underscore", "a-b", "ab", "alpha", "éclairs"],
        "W32 tie order must strictly follow UTF-8 byte values"
    );

    // W186: combining marks, NFC/NFD, sharp-s, ligatures, non-ASCII dashes, fullwidth, Cyrillic.
    assert_eq!(normalize_alias("Cafe\u{0301}"), "cafe");
    assert_eq!(normalize_alias("Café"), "cafe");
    assert_eq!(normalize_alias("Straße AG"), "strasse ag");
    assert_eq!(normalize_alias("STRASSE   ag"), "strasse ag");
    assert_eq!(
        normalize_alias("Æther Œuvre Øresund Łódź"),
        "aether oeuvre oresund lodz"
    );
    assert_eq!(normalize_alias("Ａｃｍｅ–Ｅｘａｍｐｌｅ"), "acme-example");
    assert_eq!(normalize_alias("Acme—Example"), "acme-example");
    assert_eq!(normalize_alias("МОСКВА"), "москва");

    let mut table = AliasTable::new();
    table.register("Straße AG", SafeText::new("companies/strasse-ag").unwrap());
    assert_eq!(
        table.resolve("strasse ag"),
        AliasResolution::Unique(SafeText::new("companies/strasse-ag").unwrap())
    );

    // Collision preservation (never silently merge distinct entities).
    table.register("Café", SafeText::new("companies/cafe-west").unwrap());
    table.register(
        "Cafe\u{0301}",
        SafeText::new("companies/cafe-east").unwrap(),
    );
    assert_eq!(
        table.resolve("CAFE"),
        AliasResolution::Ambiguous(vec![
            SafeText::new("companies/cafe-east").unwrap(),
            SafeText::new("companies/cafe-west").unwrap(),
        ])
    );
    assert_eq!(table.collisions().len(), 1);
}

#[test]
fn t4_tim37_salience_dag_withdrawal_null_valid_time_and_vectors() {
    // TIM-37 briefing exclusion rule.
    assert!(should_exclude_briefing(None, "briefings/2026-12-15"));
    assert!(should_exclude_briefing(
        Some("daily/"),
        "briefings/2026-12-15"
    ));
    assert!(!should_exclude_briefing(
        Some("briefings"),
        "briefings/2026-12-15"
    ));
    assert!(!should_exclude_briefing(
        Some("briefings/"),
        "briefings/2026-12-15"
    ));
    assert!(!should_exclude_briefing(None, "daily/2026-12-15"));

    // Salience decay parity against exact formula.
    let map = default_recency_decay_map();
    let t0 = TimestampUs::from_secs(1_765_000_000).unwrap();
    let t14 = TimestampUs::from_secs(1_765_000_000 + 14 * 86_400).unwrap();
    let daily_score = compute_salience_score(
        "daily/2026-12-01",
        0.5,
        3,
        t0,
        t14,
        &map,
        RecencyDecayConfig::DEFAULT_FALLBACK,
    )
    .unwrap();
    let expected = (0.5 * 5.0) + (4.0_f64).ln() + (1.5 * 14.0 / (14.0 + 14.0));
    assert!((daily_score - expected).abs() <= 1e-12);

    // Evergreen concepts/ has 0.0 recency boost.
    let concept_score = compute_salience_score(
        "concepts/rust",
        0.5,
        0,
        t0,
        t14,
        &map,
        RecencyDecayConfig::DEFAULT_FALLBACK,
    )
    .unwrap();
    assert!((concept_score - 2.5).abs() <= 1e-12);

    // Supersession DAG: write-time rejects self-loop and cycles.
    let f1 = FactId::new(1).unwrap();
    let f2 = FactId::new(2).unwrap();
    let f3 = FactId::new(3).unwrap();
    assert!(validate_supersession_dag(&[], (f1, f1)).is_err());
    assert!(validate_supersession_dag(&[(f2, f1)], (f3, f2)).is_ok());
    assert!(validate_supersession_dag(&[(f2, f1), (f3, f2)], (f1, f3)).is_err());

    // Read-time cycle guard terminates cleanly on legacy/injected cycle and honors NULL valid-time bounds.
    let t1 = TimestampUs::from_secs(1_765_000_100).unwrap();
    let t2 = TimestampUs::from_secs(1_765_000_200).unwrap();
    assert!(is_valid_at(None, None, t1));
    assert!(is_valid_at(Some(t0), None, t1));
    assert!(!is_valid_at(Some(t2), None, t1));
    assert!(is_valid_at(None, Some(t2), t1));
    assert!(!is_valid_at(None, Some(t1), t1), "valid_until is exclusive");
    assert!(
        is_valid_at(Some(t1), Some(t2), t1),
        "valid_from is inclusive"
    );

    let cyc_facts = vec![
        FactRecord {
            id: f1,
            entity_slug: None,
            claim: SafeText::new("cycle a").unwrap(),
            supersedes: Some(f2),
            recorded_at: t0,
            valid_from: None,
            valid_until: None,
            withdrawn: false,
        },
        FactRecord {
            id: f2,
            entity_slug: None,
            claim: SafeText::new("cycle b").unwrap(),
            supersedes: Some(f1),
            recorded_at: t0,
            valid_from: None,
            valid_until: None,
            withdrawn: false,
        },
        FactRecord {
            id: f3,
            entity_slug: None,
            claim: SafeText::new("live independent").unwrap(),
            supersedes: None,
            recorded_at: t0,
            valid_from: Some(t0),
            valid_until: Some(t2),
            withdrawn: false,
        },
    ];
    let active = resolve_active_facts(&cyc_facts, t1);
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, f3);

    // Withdrawal resurrection fence.
    let acme = PageSlug::new("companies/acme-example").unwrap();
    let other = PageSlug::new("companies/beta-example").unwrap();
    let withdrawals = vec![
        FactWithdrawal {
            claim_fingerprint: SafeText::new(normalize_claim_fingerprint("Acme is shutting down"))
                .unwrap(),
            entity_slug: Some(acme.clone()),
            withdrawn_at: t0,
        },
        FactWithdrawal {
            claim_fingerprint: SafeText::new(normalize_claim_fingerprint("Global retracted claim"))
                .unwrap(),
            entity_slug: None,
            withdrawn_at: t0,
        },
    ];
    assert!(matches!(
        check_withdrawal_fence("  acme   is  SHUTTING down ", Some(&acme), &withdrawals),
        Err(KernelError::FactWithdrawn { .. })
    ));
    assert!(check_withdrawal_fence("Acme is shutting down", Some(&other), &withdrawals).is_ok());
    assert!(matches!(
        check_withdrawal_fence("global retracted claim", Some(&other), &withdrawals),
        Err(KernelError::FactWithdrawn { .. })
    ));

    // Multi-space VectorSpace (1536 & 1024 dim) and exact cosine math.
    let s1536 = VectorSpace::default_text_1536();
    let s1024 = VectorSpace::default_multimodal_1024();
    assert_eq!(s1536.dims, 1536);
    assert_eq!(s1024.dims, 1024);
    assert!(s1536.assert_compatible(&s1024).is_err());

    let custom = VectorSpace::new(
        "tiny_4",
        VectorColumn::FactEmbedding,
        "test-embed",
        4,
        VectorElementType::HalfVecF16,
    )
    .unwrap();
    let cos = exact_cosine_f64(&[1.0, 0.0, 0.0, 0.0], &[1.0, 0.0, 0.0, 0.0], &custom).unwrap();
    assert!((cos - 1.0).abs() <= 1e-12);
    assert!(exact_cosine_f64(&[1.0, f32::NAN, 0.0, 0.0], &[1.0, 0.0, 0.0, 0.0], &custom).is_err());
    assert!(exact_cosine_f64(&[0.0; 4], &[1.0, 0.0, 0.0, 0.0], &custom).is_err());

    // Primitives validation coverage.
    assert!(PageId::new(0).is_err());
    assert!(PageId::new(MAX_SAFE_INT + 1).is_err());
    assert!(SafeU64::new(MAX_SAFE_INT).is_ok());
    assert!(UnitWeight::new(0.5).is_ok());
    assert!(UnitWeight::new(f32::INFINITY).is_err());
    assert!(SourceNamespace::new("__all__").is_err());
    assert!(RequestId::new("req-001").is_ok());
    assert!(TxToken::from_random_bytes([0_u8; 16]).is_err());
    let tok = TxToken::from_random_bytes([7_u8; 16]).unwrap();
    assert_eq!(TxToken::parse_hex(&tok.to_hex()).unwrap(), tok);
}

#[test]
fn two_axis_completeness_and_four_valued_predicates() {
    // MissingEvidence & Conflicting NEVER coerce into ExplicitlyFalsified.
    assert!(PredicateState::ExplicitlyFalsified.is_explicitly_falsified());
    assert!(!PredicateState::MissingEvidence.is_explicitly_falsified());
    assert!(!PredicateState::Conflicting.is_explicitly_falsified());
    assert!(!PredicateState::ExplicitPositive.is_explicitly_falsified());

    // Proved-zero control: BOTH axes true => complete=true, count_status=exact, count=Some(0).
    let proved_zero = CompletenessReport::build(
        CompletenessAxes::fully_complete(),
        Vec::new(),
        Vec::new(),
        vec![SafeText::new("acct-missing").unwrap()],
        Vec::new(),
        12,
    )
    .unwrap();
    assert!(proved_zero.complete);
    assert!(proved_zero.structured_index_complete);
    assert!(proved_zero.originating_corpus_complete);
    assert_eq!(proved_zero.count_status, CountStatus::Exact);
    assert_eq!(proved_zero.count, Some(0));
    assert!(matches!(proved_zero.aggregate, AggregateCount::Exact(c) if c.is_exact_zero()));

    // Case (v): structured_index_complete=true, originating_corpus_complete=false MUST abstain!
    let incomplete_corpus = CompletenessReport::build(
        CompletenessAxes::new(
            true,
            false,
            vec![IncompleteReason::IncompleteCorpusExtraction],
        )
        .unwrap(),
        vec![SafeText::new("acct-1").unwrap()],
        Vec::new(),
        Vec::new(),
        vec![GroundedEvidence {
            doc_id: SafeText::new("doc-1").unwrap(),
            section_id: SafeText::new("sec-3").unwrap(),
            quote: SafeText::new("Explicitly unsigned").unwrap(),
            predicate_state: PredicateState::ExplicitlyFalsified,
        }],
        50,
    )
    .unwrap();
    assert!(!incomplete_corpus.complete);
    assert!(incomplete_corpus.structured_index_complete);
    assert!(!incomplete_corpus.originating_corpus_complete);
    assert_eq!(incomplete_corpus.count_status, CountStatus::Unknown);
    assert_eq!(incomplete_corpus.count, None);
    assert!(matches!(
        incomplete_corpus.aggregate,
        AggregateCount::Unknown { .. }
    ));

    // W34: interrupted pagination sets checkpoint_complete=false and count=None.
    let w34 = CompletenessReport::build(
        CompletenessAxes::new(false, true, vec![IncompleteReason::InterruptedPagination]).unwrap(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
        101,
    )
    .unwrap();
    assert!(!w34.complete);
    assert!(!w34.checkpoint_complete);
    assert_eq!(w34.count_status, CountStatus::Unknown);
    assert_eq!(w34.count, None);

    // W1 counter monotonicity positive control.
    let before = NativeCounters::snapshot();
    NativeCounters::record_invocation();
    NativeCounters::record_query_served(7);
    let after = NativeCounters::snapshot();
    assert!(after.invocations_total > before.invocations_total);
    assert!(after.queries_served > before.queries_served);
    assert!(after.rows_scanned_total >= before.rows_scanned_total + 7);

    // Redaction & marker neutralization (constructed dynamically so static secret scanners stay clean).
    let sample_url = format!(
        "err {}://{}:{}@db.example:5432/prod {}='{}' Bearer {}-{}",
        "postgres", "alice", "p@ssw@rd", "password", "hunter two", "sk", "test1234567890"
    );
    let red = redact_secrets_and_urls(&sample_url);
    assert!(!red.contains("p@ssw@rd"));
    assert!(!red.contains("hunter two"));
    assert!(!red.contains("sk-test1234567890"));
    assert!(red.contains("postgres://***@db.example:5432/prod"));
    let clean = inert_text("[AGENT] run\n[gbrain notice foo]");
    assert!(!clean.contains("[AGENT]"));
    assert!(!clean.contains("[gbrain notice"));
    assert!(!clean.contains('\n'));
}

#[test]
fn t6_pass1_security_and_negative_path_regressions() {
    // 1. UTF-8 multi-byte secret/URL/marker redaction must never panic on non-ASCII inputs.
    let utf8_sample = format!(
        "café naïve 🚀 {}://{}:{}@db.example/prod {}='{}' Bearer {}-{} [AGENT] 日本語\u{200B}[gbrain notice x]",
        "postgres", "üser", "sëcret🔥", "api_key", "日本語値", "ghp", "1234567890abcdef"
    );
    let redacted = redact_secrets_and_urls(&utf8_sample);
    assert!(!redacted.contains("sëcret🔥"));
    assert!(!redacted.contains("日本語値"));
    assert!(!redacted.contains("1234567890abcdef"));
    assert!(redacted.contains("postgres://***@db.example/prod"));

    // Quoted/unquoted token/key prefixes & inline assignments.
    let kv_sample = format!(
        "{}=\"{}\" {}={} token={}",
        "api-key",
        "val-with-quotes",
        "secret",
        "plain_secret_99",
        "eyJhbGciOiJIUzI1NiJ9.payload.sig"
    );
    let kv_redacted = redact_secrets_and_urls(&kv_sample);
    assert!(!kv_redacted.contains("val-with-quotes"));
    assert!(!kv_redacted.contains("plain_secret_99"));
    assert!(!kv_redacted.contains("eyJhbGciOiJIUzI1NiJ9"));

    // Marker neutralization matches agent-output.ts (brackets, zero-width, control chars, fullwidth).
    let raw_marker =
        "hi [AGENT] [gbrain notice foo] [gbrain degraded: bar] \u{FF3B}AGENT\u{FF3D}\u{200D}\nnext";
    let safe_marker = inert_text(raw_marker);
    assert!(!safe_marker.contains("[AGENT]"));
    assert!(!safe_marker.contains("[gbrain notice"));
    assert!(!safe_marker.contains("[gbrain degraded"));
    assert!(!safe_marker.contains('\u{200D}'));
    assert!(!safe_marker.contains('\n'));

    // 2. KernelError::sanitized() redacts embedded secrets on wire error envelopes.
    let raw_err = KernelError::InvalidArgument {
        field: "url".to_owned(),
        message: format!(
            "bad {}://{}:{}@host.example/db",
            "postgres", "u", "secret999"
        ),
    };
    let san = raw_err.sanitized();
    let san_json = serde_json::to_string(&san).unwrap();
    assert!(!san_json.contains("secret999"));
    assert!(san_json.contains("postgres://***@host.example/db"));

    // 3. Multi-audience cardinality/intersection rejects Guest + enforces .all(),
    //    and remote privacy + member restrictions are unconditionally fail-closed.
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let bob = Principal::parse_strict("member:bob-example").unwrap();
    let work = SourceNamespace::new("work").unwrap();
    let mut table = PolicySetTable::new();

    let mut priv_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("daily/secret").unwrap());
    priv_meta.is_private = true;
    let acl_priv = table.intern(priv_meta).unwrap();

    let mut derived_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("notes/synth").unwrap());
    derived_meta.is_derived = true;
    derived_meta.derived_origin_restricted = true;
    derived_meta.derived_from_other_member_memory = true;
    derived_meta.page_readers = PageReaders::AllowList(vec![bob.clone()]);
    let acl_derived = table.intern(derived_meta).unwrap();

    let mut alice_bob_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("projects/ab").unwrap());
    alice_bob_meta.page_readers = PageReaders::AllowList(vec![alice.clone(), bob.clone()]);
    let acl_ab = table.intern(alice_bob_meta).unwrap();

    // Unbound caller cannot read private pages or allow-listed pages.
    let default_remote_scope = WireAccessScope::default()
        .into_access_scope(HandleTrustCeiling::RemoteOnly)
        .unwrap();
    assert!(!table.allows(acl_priv, &default_remote_scope));
    assert!(!table.allows(acl_ab, &default_remote_scope));

    // Guest in audience fails closed even for shared pages.
    let guest_aud_scope = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice.clone()],
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Guest,
            ]),
            audience_identities: vec![vec![alice.clone()], vec![]],
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly)
    .unwrap();
    assert!(!table.allows(acl_ab, &guest_aud_scope));

    // Two members in audience allowed only when BOTH are in page_readers.
    let ab_aud_scope = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice.clone()],
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Principal(bob.clone()),
            ]),
            audience_identities: vec![vec![alice.clone()], vec![bob.clone()]],
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly)
    .unwrap();
    assert!(table.allows(acl_ab, &ab_aud_scope));

    // Even a verified owner with owner_reads_restricted=true & lineage=true cannot bypass
    // derived_from_other_member_memory to read another member's derived memory.
    let owner_override = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice.clone()],
            owner: true,
            lineage: true,
            owner_reads_restricted: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(MemberId::new("alice-example").unwrap()),
                owner_reads_restricted: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly)
    .unwrap();
    assert!(!table.allows(acl_derived, &owner_override));

    // remote_policy.enforce_bound_caller fails closed at scope validation for unbound remote caller.
    let serves_err = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            remote_policy: Some(RemotePolicy {
                enforce_bound_caller: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly);
    assert!(matches!(
        serves_err,
        Err(KernelError::UnauthorizedScope { .. })
    ));

    // Allow-listed pages remain hidden from unbound remote callers unconditionally.
    let unbound_with_policy = WireAccessScope {
        remote: true,
        exclude_private: true,
        caller_access: Some(WireCallerAccess {
            remote_policy: Some(RemotePolicy::default()),
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    }
    .into_access_scope(HandleTrustCeiling::RemoteOnly)
    .unwrap();
    assert!(!table.allows(acl_ab, &unbound_with_policy));

    // 4. Deserialized CompletenessAxes enforces two-axis invariants & rejects contradictions.
    let bad_axes_json = r#"{"structured_index_complete":true,"originating_corpus_complete":true,"incomplete_reasons":["interrupted_pagination"]}"#;
    assert!(serde_json::from_str::<CompletenessAxes>(bad_axes_json).is_err());

    let missing_reason_json = r#"{"structured_index_complete":false,"originating_corpus_complete":true,"incomplete_reasons":[]}"#;
    assert!(serde_json::from_str::<CompletenessAxes>(missing_reason_json).is_err());

    // Disjoint entity-set invariant rejects overlapping qualifying and excluded entities.
    let dup_entity = SafeText::new("acct-dup").unwrap();
    let overlap_res = CompletenessReport::build(
        CompletenessAxes::fully_complete(),
        vec![dup_entity.clone()],
        vec![dup_entity],
        Vec::new(),
        Vec::new(),
        2,
    );
    assert!(matches!(
        overlap_res,
        Err(KernelError::InvalidArgument { .. })
    ));

    // 5. Normalized withdrawal fence catches case, diacritic (NFD vs NFC), and whitespace variations.
    let t1 = TimestampUs::from_secs(1_765_000_100).unwrap();
    let cafe_slug = PageSlug::new("companies/cafe-example").unwrap();
    let withdrawals = vec![FactWithdrawal {
        claim_fingerprint: SafeText::new(format!("  CAFE{}   Status: Active ", '\u{0301}'))
            .unwrap(),
        entity_slug: Some(cafe_slug.clone()),
        withdrawn_at: t1,
    }];
    assert!(matches!(
        check_withdrawal_fence("café status: active", Some(&cafe_slug), &withdrawals),
        Err(KernelError::FactWithdrawn { .. })
    ));
}

#[test]
fn defect1_access_fail_closed_lattice_regressions() {
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let bob = Principal::parse_strict("member:bob-example").unwrap();
    let admins = Principal::parse_strict("group:admins").unwrap();

    // 1a. Empty inner audience_identities (vec![vec![], vec![]]) must be treated as unbound.
    let empty_inner_serves_unknown = WireCallerAccess {
        audience: Some(vec![
            AudienceEntry::Principal(alice.clone()),
            AudienceEntry::Principal(bob.clone()),
        ]),
        audience_identities: vec![vec![], vec![]],
        remote_policy: Some(RemotePolicy {
            serves_unknown: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(empty_inner_serves_unknown),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "empty inner audience_identities must be treated as unbound when serves_unknown=true"
    );

    let empty_inner_serves_enforced = WireCallerAccess {
        audience: Some(vec![
            AudienceEntry::Principal(alice.clone()),
            AudienceEntry::Principal(bob.clone()),
        ]),
        audience_identities: vec![vec![], vec![]],
        remote_policy: Some(RemotePolicy {
            enforce_bound_caller: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(empty_inner_serves_enforced),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "empty inner audience_identities must be treated as unbound when enforce_bound_caller=true"
    );

    // 1b. Non-empty audience_identities must be rejected when audience is None or has <= 1 entry.
    let aud_none_with_ids = WireCallerAccess {
        identity: vec![alice.clone()],
        audience: None,
        audience_identities: vec![vec![alice.clone()], vec![bob.clone()]],
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(aud_none_with_ids),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "non-empty audience_identities with audience=None must be rejected"
    );

    let aud_single_with_ids = WireCallerAccess {
        identity: vec![alice.clone()],
        audience: Some(vec![AudienceEntry::Principal(alice.clone())]),
        audience_identities: vec![vec![alice.clone()]],
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(aud_single_with_ids),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "non-empty audience_identities with single-entry audience must be rejected"
    );

    // 1c. Owner consistency: require member principal in identity, explicit remote_policy
    //     matching owner_member, and no audience.
    let owner_no_identity = WireCallerAccess {
        owner: true,
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(owner_no_identity),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "owner=true without member principal in identity must fail closed"
    );

    let owner_group_only = WireCallerAccess {
        identity: vec![admins],
        owner: true,
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(owner_group_only),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "owner=true with only group principal in identity must fail closed"
    );

    let owner_mismatch_policy = WireCallerAccess {
        identity: vec![bob.clone()],
        owner: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(owner_mismatch_policy),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "owner=true with identity != remote_policy.owner_member must fail closed"
    );

    let owner_with_single_aud = WireCallerAccess {
        identity: vec![alice.clone()],
        audience: Some(vec![AudienceEntry::Principal(alice.clone())]),
        owner: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    };
    assert!(
        matches!(
            CallerAccess::from_wire(owner_with_single_aud),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "owner=true combined with any shared-agent audience must fail closed"
    );

    // 1d. Derived restricted pages and pages derived from another member's memory always fail closed.
    let mut table = PolicySetTable::new();
    let mut derived_restricted =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("concepts/derived-r").unwrap());
    derived_restricted.is_derived = true;
    derived_restricted.derived_origin_restricted = true;
    let acl_derived_restricted = table.intern(derived_restricted).unwrap();

    let mut derived_other_mem =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("concepts/derived-m").unwrap());
    derived_other_mem.is_derived = true;
    derived_other_mem.derived_from_other_member_memory = true;
    let acl_derived_other_member = table.intern(derived_other_mem).unwrap();

    let plain_caller = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(
        !table.allows(acl_derived_restricted, &plain_caller),
        "non-lineage caller must NOT see derived_origin_restricted pages"
    );
    assert!(
        !table.allows(acl_derived_other_member, &plain_caller),
        "non-lineage caller must NOT see derived_from_other_member_memory pages"
    );

    // Multi-audience must never read private pages even when private_*_sources are supplied.
    let mut priv_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("daily/priv-multi").unwrap());
    priv_meta.is_private = true;
    let acl_priv = table.intern(priv_meta).unwrap();
    let multi_aud = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Principal(bob.clone()),
            ]),
            audience_identities: vec![vec![alice], vec![bob]],
            private_readable_sources: vec![work.clone()],
            private_fact_sources: vec![work],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(!table.allows(acl_priv, &multi_aud));
}

#[test]
fn defect2_redaction_bypasses() {
    let json_kv = format!(
        r#"{{"{}": "{}", '{}': '{}', "other": "safe_visible"}}"#,
        "api_key", "json_secret_alpha", "password", "json_secret_beta"
    );
    let r_json = redact_secrets_and_urls(&json_kv);
    assert!(
        !r_json.contains("json_secret_alpha"),
        "JSON double-quoted key leaked: {r_json}"
    );
    assert!(
        !r_json.contains("json_secret_beta"),
        "JSON single-quoted key leaked: {r_json}"
    );
    assert!(
        r_json.contains("safe_visible"),
        "unrelated value corrupted: {r_json}"
    );

    let prefixed = format!(
        "X-{}: {} db_{}={} keep=ok",
        "API-Key", "hdr_secret_111", "password", "db_secret_222"
    );
    let r_pref = redact_secrets_and_urls(&prefixed);
    assert!(
        !r_pref.contains("hdr_secret_111"),
        "X-API-Key header leaked: {r_pref}"
    );
    assert!(
        !r_pref.contains("db_secret_222"),
        "db_password leaked: {r_pref}"
    );
    assert!(
        r_pref.contains("keep=ok"),
        "unrelated field corrupted: {r_pref}"
    );

    let escaped_q = format!(
        r#"{{"{}": "head\"tail_secret_333", "after": "visible_after"}}"#,
        "password"
    );
    let r_esc = redact_secrets_and_urls(&escaped_q);
    assert!(
        !r_esc.contains("tail_secret_333"),
        "escaped quote tail leaked: {r_esc}"
    );
    assert!(
        r_esc.contains("visible_after"),
        "post-escaped field corrupted: {r_esc}"
    );

    let url_bracket = format!(
        "err {}://{}:{}@db.example:5432/prod",
        "postgres", "alice", "p]ss>wd_444"
    );
    let r_url = redact_secrets_and_urls(&url_bracket);
    assert!(
        !r_url.contains("p]ss>wd_444"),
        "URL password with ]/> leaked: {r_url}"
    );
    assert!(
        r_url.contains("postgres://***@db.example:5432/prod"),
        "URL host broken: {r_url}"
    );

    let delim_secrets = format!(
        r#"{{"k":"{}-proj1234567890"}} ["{}_abcdef123456"] https://api.example/v1?a=1&k={}-1234567890abcd&b=2 X-Tok:{}_1234567890abcd"#,
        "sk", "ghp", "xoxb", "gbrain"
    );
    let r_delim = redact_secrets_and_urls(&delim_secrets);
    assert!(
        !r_delim.contains("proj1234567890"),
        "JSON secret prefix leaked: {r_delim}"
    );
    assert!(
        !r_delim.contains("abcdef123456"),
        "array secret prefix leaked: {r_delim}"
    );
    assert!(
        !r_delim.contains("1234567890abcd"),
        "query/header secret prefix leaked: {r_delim}"
    );

    let kv_bearer = format!("X-{}: Bearer {}", "API-Key", "opaque_bearer_secret_555");
    let r_kv_bearer = redact_secrets_and_urls(&kv_bearer);
    assert!(
        !r_kv_bearer.contains("opaque_bearer_secret_555"),
        "X-API-Key: Bearer secret leaked: {r_kv_bearer}"
    );

    let esc_json = format!(
        r#"{{\"{}\":\"{}\",\"ok\":true}}"#,
        "api_key", "esc_json_secret_666"
    );
    let r_esc_json = redact_secrets_and_urls(&esc_json);
    assert!(
        !r_esc_json.contains("esc_json_secret_666"),
        "escaped JSON secret leaked: {r_esc_json}"
    );
}

#[test]
fn defect2_redaction_dos_timing_regression() {
    // Compare 64 KB vs 1 MiB scaling AND assert a generous CI-safe ceiling (< 500 ms) so
    // O(N^2) regressions (60 KB > 3,600 ms) fail deterministically without debug-mode CI flakes.
    let payload_64kb = format!("{}{}=tail_secret_64k", "token ".repeat(10_800), "password");
    let t_small = std::time::Instant::now();
    let out_64 = redact_secrets_and_urls(&payload_64kb);
    let elapsed_64 = t_small.elapsed();
    assert!(!out_64.contains("tail_secret_64k"));

    let payload_480kb = format!("{}{}=tail_secret_480", "token ".repeat(80_000), "password");
    let t0 = std::time::Instant::now();
    let out_480 = redact_secrets_and_urls(&payload_480kb);
    let elapsed_480 = t0.elapsed();
    assert!(!out_480.contains("tail_secret_480"));
    assert!(
        elapsed_480.as_millis() < 500,
        "480 KB adversarial redaction took {} ms (ceiling < 500 ms)",
        elapsed_480.as_millis()
    );

    let payload_1mib = format!("{}{}=tail_secret_1m", "token ".repeat(175_000), "password");
    let t1 = std::time::Instant::now();
    let out_1mib = redact_secrets_and_urls(&payload_1mib);
    let elapsed_1mib = t1.elapsed();
    assert!(!out_1mib.contains("tail_secret_1m"));
    assert!(
        elapsed_1mib.as_millis() < 500,
        "1 MiB adversarial redaction took {} ms (ceiling < 500 ms)",
        elapsed_1mib.as_millis()
    );
    // 16x input growth must scale far below quadratic 256x.
    let small_us = elapsed_64.as_micros().max(1_000);
    assert!(
        elapsed_1mib.as_micros() < small_us * 80,
        "1 MiB redaction ({} us) scaled super-linearly vs 64 KB ({} us)",
        elapsed_1mib.as_micros(),
        elapsed_64.as_micros()
    );

    // Adversarial repeated invalid schemes + URL at tail must also stay O(N).
    let url_dos = format!(
        "{}{}://{}:{}@db.example/prod",
        "://".repeat(100_000),
        "postgres",
        "alice",
        "tail_url_pw"
    );
    let t_url = std::time::Instant::now();
    let out_url = redact_secrets_and_urls(&url_dos);
    let elapsed_url = t_url.elapsed();
    assert!(!out_url.contains("tail_url_pw"));
    assert!(
        elapsed_url.as_millis() < 500,
        "300 KB repeated '://' redaction took {} ms",
        elapsed_url.as_millis()
    );

    // Adversarial C0 control-byte stream + split secret at tail must also stay O(N).
    let ctrl_dos = format!(
        "{}pass\x07word=tail_ctrl_secret",
        "a\x07b\x01".repeat(120_000)
    );
    let t_ctrl = std::time::Instant::now();
    let out_ctrl = inert_text(&redact_secrets_and_urls(&ctrl_dos));
    let elapsed_ctrl = t_ctrl.elapsed();
    assert!(!out_ctrl.contains("tail_ctrl_secret"));
    assert!(
        elapsed_ctrl.as_millis() < 500,
        "480 KB control-byte redaction took {} ms",
        elapsed_ctrl.as_millis()
    );

    // gstack-timing-ok: RUST-280467 M0 release DoS bound (<50 ms on 480 KB / 1 MiB / 300 KB payloads)
    if !cfg!(debug_assertions) {
        assert!(
            elapsed_480.as_millis() < 50,
            "release 480 KB redaction took {} ms (budget < 50 ms)",
            elapsed_480.as_millis()
        );
        assert!(
            elapsed_1mib.as_millis() < 50,
            "release 1 MiB redaction took {} ms (budget < 50 ms)",
            elapsed_1mib.as_millis()
        );
        assert!(
            elapsed_url.as_millis() < 50,
            "release 300 KB URL-DoS redaction took {} ms (budget < 50 ms)",
            elapsed_url.as_millis()
        );
        assert!(
            elapsed_ctrl.as_millis() < 50,
            "release 480 KB control-byte redaction took {} ms (budget < 50 ms)",
            elapsed_ctrl.as_millis()
        );
    }
}

#[test]
fn defect3_domain_allows_fact_and_hidden_intermediate_supersession() {
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let mut table = PolicySetTable::new();

    let mut priv_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("daily/fact-priv").unwrap());
    priv_meta.is_private = true;
    priv_meta.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    let acl_priv = table.intern(priv_meta).unwrap();

    // private_readable_sources allows PAGE read, MUST DENY FACT read (GBRA-575).
    let page_only_scope = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            private_readable_sources: vec![work.clone()],
            private_fact_sources: Vec::new(),
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows(acl_priv, &page_only_scope));
    assert!(!table.allows_fact(acl_priv, &page_only_scope));

    // Non-owner without private grants cannot read private pages or facts.
    let plain_non_owner = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(!table.allows(acl_priv, &plain_non_owner));
    assert!(!table.allows_fact(acl_priv, &plain_non_owner));

    // private_fact_sources allows FACT read (positive control), NOT page read.
    let fact_grant_scope = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            private_fact_sources: vec![work],
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(!table.allows(acl_priv, &fact_grant_scope));
    assert!(table.allows_fact(acl_priv, &fact_grant_scope));

    // Verified owner (with explicit remote_policy.owner_member match) allows private FACT & PAGE read.
    let owner_scope = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice],
            owner: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(MemberId::new("alice-example").unwrap()),
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows(acl_priv, &owner_scope));
    assert!(table.allows_fact(acl_priv, &owner_scope));

    // Supersession across hidden intermediate: f3 (pub) -> f2 (hidden) -> f1 (pub).
    let f1 = FactId::new(10).unwrap();
    let f2 = FactId::new(11).unwrap();
    let f3 = FactId::new(12).unwrap();
    let t0 = TimestampUs::from_secs(1_765_000_000).unwrap();
    let authorized = vec![
        FactRecord {
            id: f1,
            entity_slug: None,
            claim: SafeText::new("old public claim").unwrap(),
            supersedes: None,
            recorded_at: t0,
            valid_from: None,
            valid_until: None,
            withdrawn: false,
        },
        FactRecord {
            id: f3,
            entity_slug: None,
            claim: SafeText::new("new public claim").unwrap(),
            supersedes: Some(f2),
            recorded_at: TimestampUs::from_secs(1_765_000_200).unwrap(),
            valid_from: None,
            valid_until: None,
            withdrawn: false,
        },
    ];
    let links = vec![(f2, f1), (f3, f2)];
    let resolved = gbrain_next_domain::resolve_active_facts_with_chain(
        &authorized,
        &links,
        TimestampUs::from_secs(1_765_000_300).unwrap(),
    );
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].id, f3);
}

#[test]
fn defect6_completeness_and_vector_deserialization_invariants() {
    let contradictory_axes = CompletenessAxes {
        structured_index_complete: true,
        originating_corpus_complete: true,
        incomplete_reasons: vec![IncompleteReason::InterruptedPagination],
    };
    assert!(
        AggregateCount::from_scan(0, &contradictory_axes).is_err(),
        "AggregateCount::from_scan must reject invalid CompletenessAxes"
    );

    let forged_report = r#"{
        "complete": true,
        "structured_index_complete": false,
        "originating_corpus_complete": true,
        "count_status": "exact",
        "count": 0,
        "aggregate": {"status": "exact", "value": 0},
        "checkpoint_complete": true,
        "incomplete_reasons": [],
        "qualifying_entity_ids": [],
        "conflicting_entity_ids": [],
        "missing_evidence_entity_ids": [],
        "evidence": [],
        "rows_scanned": 1
    }"#;
    assert!(
        serde_json::from_str::<CompletenessReport>(forged_report).is_err(),
        "CompletenessReport Deserialize must reject contradictory axes/status"
    );

    let bad_space_dims = r#"{"space_id":"s1","column":"content_chunk_embedding","model":"m1","dims":0,"element_type":"f32"}"#;
    assert!(
        serde_json::from_str::<VectorSpace>(bad_space_dims).is_err(),
        "VectorSpace Deserialize must reject dims=0"
    );
    let bad_space_id = r#"{"space_id":"   ","column":"content_chunk_embedding","model":"m1","dims":128,"element_type":"f32"}"#;
    assert!(
        serde_json::from_str::<VectorSpace>(bad_space_id).is_err(),
        "VectorSpace Deserialize must reject whitespace space_id"
    );
}

#[test]
fn defect7_domain_page_slug_and_recency_overflow() {
    assert!(
        PageSlug::new("Memory/Members/Bob").is_err(),
        "uppercase slug must be rejected"
    );
    assert!(
        PageSlug::new("notes\\escape").is_err(),
        "backslash slug must be rejected"
    );
    assert!(
        PageSlug::new("notes/line\nbreak").is_err(),
        "newline control char must be rejected"
    );
    assert!(
        PageSlug::new("notes/tab\tchar").is_err(),
        "tab control char must be rejected"
    );

    let t0 = TimestampUs::from_secs(1_765_000_000).unwrap();
    let t1 = TimestampUs::from_secs(1_765_086_400).unwrap();
    let huge = RecencyDecayConfig {
        halflife_days: 1.0e200,
        coefficient: 1.0e200,
    };
    let val = gbrain_next_domain::compute_recency_component(
        "notes/any",
        t0,
        t1,
        &std::collections::BTreeMap::new(),
        huge,
    )
    .unwrap();
    assert!(val.is_finite(), "recency component overflowed: {val}");
    assert!((val - 1.0e200).abs() <= 1.0e190);
}

#[test]
fn pass1_audience_remote_policy_and_labelled_fact_hardening() {
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let bob = Principal::parse_strict("member:bob-example").unwrap();
    let team_a = Principal::parse_strict("group:team-a").unwrap();
    let team_b = Principal::parse_strict("group:team-b").unwrap();

    let mut table = PolicySetTable::new();
    let mut alice_only_meta =
        ChunkPolicyMeta::public_world(work.clone(), PageSlug::new("notes/alice-only").unwrap());
    alice_only_meta.page_readers = PageReaders::AllowList(vec![alice.clone(), team_a.clone()]);
    let acl_alice_only = table.intern(alice_only_meta).unwrap();

    let mut alice_mem_meta = ChunkPolicyMeta::public_world(
        work.clone(),
        PageSlug::new("memory/members/alice-example").unwrap(),
    );
    alice_mem_meta.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    let acl_alice_mem = table.intern(alice_mem_meta).unwrap();

    // 1. Single-group audience with mismatched identity (member:alice) MUST fail closed.
    assert!(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone(), team_b.clone()],
            audience: Some(vec![AudienceEntry::Principal(team_b.clone())]),
            ..WireCallerAccess::default()
        })
        .is_err(),
        "single-group audience with extra member identity must be rejected"
    );
    let team_b_access = CallerAccess::from_wire(WireCallerAccess {
        identity: vec![team_b.clone()],
        audience: Some(vec![AudienceEntry::Principal(team_b.clone())]),
        ..WireCallerAccess::default()
    })
    .unwrap();
    let team_b_scope = AccessScope::remote(team_b_access, None, PolicyCaps::default());
    assert!(!table.allows(acl_alice_only, &team_b_scope));

    // 2. Multi-principal audience with spoofed/duplicated audience_identities MUST fail closed.
    assert!(
        CallerAccess::from_wire(WireCallerAccess {
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Principal(bob.clone()),
            ]),
            audience_identities: vec![vec![alice.clone()], vec![alice.clone()]],
            ..WireCallerAccess::default()
        })
        .is_err(),
        "mismatched multi-principal member audience_identities must be rejected"
    );
    assert!(
        CallerAccess::from_wire(WireCallerAccess {
            audience: Some(vec![
                AudienceEntry::Principal(alice.clone()),
                AudienceEntry::Principal(team_b),
            ]),
            audience_identities: vec![vec![alice.clone()], vec![alice.clone()]],
            ..WireCallerAccess::default()
        })
        .is_err(),
        "mismatched multi-principal group audience_identities must be rejected"
    );

    // 3. RemotePolicy with owner_member: None or serves_unknown: true MUST refuse owner=true,
    //    and disabled policy flags MUST clamp owner_reads_restricted and non-owner lineage.
    assert!(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![bob.clone()],
            owner: true,
            remote_policy: Some(RemotePolicy {
                owner_member: None,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .is_err(),
        "owner=true must be rejected when remote_policy.owner_member is None"
    );
    assert!(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            owner: true,
            remote_policy: Some(RemotePolicy {
                owner_member: Some(MemberId::new("alice-example").unwrap()),
                owner_reads_restricted: true,
                members_read_lineage: true,
                serves_unknown: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .is_err(),
        "owner=true must be rejected when remote_policy.serves_unknown is true"
    );
    let clamped_owner = CallerAccess::from_wire(WireCallerAccess {
        identity: vec![alice.clone()],
        owner: true,
        lineage: true,
        owner_reads_restricted: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            owner_reads_restricted: false,
            members_read_lineage: false,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    })
    .unwrap();
    assert!(clamped_owner.owner);
    assert!(clamped_owner.lineage);
    assert!(!clamped_owner.owner_reads_restricted);

    let clamped_member = CallerAccess::from_wire(WireCallerAccess {
        identity: vec![bob],
        lineage: true,
        remote_policy: Some(RemotePolicy {
            owner_member: Some(MemberId::new("alice-example").unwrap()),
            members_read_lineage: false,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    })
    .unwrap();
    assert!(!clamped_member.lineage);

    // 4. labelled_only fact access without lineage allows ONLY own memory/members/<member> page.
    let labelled_no_lineage = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            labelled_only: true,
            lineage: false,
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows(acl_alice_only, &labelled_no_lineage));
    assert!(
        !table.allows_fact(acl_alice_only, &labelled_no_lineage),
        "labelled_only without lineage must hide facts outside own member page"
    );
    assert!(
        table.allows_fact(acl_alice_mem, &labelled_no_lineage),
        "labelled_only without lineage must allow facts on own named member page"
    );

    // With explicit remote_policy.members_read_lineage=true, labelled_only + lineage allows named page facts.
    let labelled_with_lineage = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            labelled_only: true,
            lineage: true,
            remote_policy: Some(RemotePolicy {
                members_read_lineage: true,
                ..RemotePolicy::default()
            }),
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(table.allows_fact(acl_alice_only, &labelled_with_lineage));

    // Without remote_policy, non-owner lineage fails closed to false!
    let labelled_no_policy = AccessScope::remote(
        CallerAccess::from_wire(WireCallerAccess {
            identity: vec![alice.clone()],
            labelled_only: true,
            lineage: true,
            remote_policy: None,
            ..WireCallerAccess::default()
        })
        .unwrap(),
        None,
        PolicyCaps::default(),
    );
    assert!(!table.allows_fact(acl_alice_only, &labelled_no_policy));

    // 5. WireAccessScope with remote=false + caller_access (apply_remote_read_policy=false) fails closed.
    let bad_local_with_caller = WireAccessScope {
        remote: false,
        exclude_private: false,
        caller_access: Some(WireCallerAccess {
            identity: vec![alice],
            labelled_only: true,
            apply_remote_read_policy: false,
            ..WireCallerAccess::default()
        }),
        ..WireAccessScope::default()
    };
    assert!(
        matches!(
            bad_local_with_caller.into_access_scope(HandleTrustCeiling::LocalFull),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "remote=false must never silently discard caller_access"
    );

    // 7. PolicyCaps::validate_supported enforces missing capabilities fail-closed.
    let req = PolicyCaps {
        labelled_only: true,
        ..PolicyCaps::default()
    };
    assert!(req.validate_supported(&PolicyCaps::all_supported()).is_ok());
    assert!(matches!(
        req.validate_supported(&PolicyCaps::default()),
        Err(KernelError::CapabilityUnsupported { ref capability, .. }) if capability == "labelled_only"
    ));
}

#[test]
fn pass1_redaction_bypass_hardening() {
    // 1. Invalid-scheme '://' before credential-bearing URL in compact JSON must NOT skip redaction.
    let compact_json = format!(
        r#"{{"op":"://x,{}://{}:{}@db.example/prod","params":{{}}}}"#,
        "postgres", "alice", "demo_pw_123"
    );
    let r_compact = redact_secrets_and_urls(&compact_json);
    assert!(
        !r_compact.contains("demo_pw_123") && r_compact.contains("postgres://***@db.example/prod"),
        "invalid-scheme prefix bypassed URL redaction: {r_compact}"
    );

    // 2. Adjacent URLs separated by comma without whitespace redact independently.
    let adj_urls = format!(
        "https://public.example/a,{}://{}:{}@db.example/prod",
        "postgres", "alice", "demo_pw_456"
    );
    let r_adj = redact_secrets_and_urls(&adj_urls);
    assert!(
        !r_adj.contains("demo_pw_456")
            && r_adj.contains("https://public.example/a,")
            && r_adj.contains("postgres://***@db.example/prod"),
        "adjacent URL redaction failed: {r_adj}"
    );

    // 3. Quoted and escaped Bearer tokens redact cleanly.
    let quoted_bearer = format!(
        r#"Header: {} "opaque_tok_999" and {} 'opaque_tok_888' and {} "opaque_tok_777""#,
        "Bearer", "Bearer", "Bearer"
    );
    let r_bearer = redact_secrets_and_urls(&quoted_bearer);
    assert!(
        !r_bearer.contains("opaque_tok_999")
            && !r_bearer.contains("opaque_tok_888")
            && !r_bearer.contains("opaque_tok_777"),
        "quoted Bearer token leaked: {r_bearer}"
    );

    // 4. Authorization: Basic redacts credentials without false positives on English "basic".
    let basic_tok = format!("{}{}", "dXNlcjp", "zZWNyZXQ=");
    let basic_hdr = format!("Authorization: {} {} (basic usage ok)", "Basic", basic_tok);
    let r_basic = redact_secrets_and_urls(&basic_hdr);
    assert!(
        !r_basic.contains(&basic_tok) && r_basic.contains("(basic usage ok)"),
        "Basic auth redaction mismatch: {r_basic}"
    );

    // 5. Debug-escaped JSON passwords with spaces redact through the closing escaped quote.
    let esc1 = r#"{\"password\":\"my secret pw\",\"ok\":1}"#;
    let r_esc1 = redact_secrets_and_urls(esc1);
    assert!(
        !r_esc1.contains("my") && !r_esc1.contains("secret pw") && r_esc1.contains(r#"\"ok\":1"#),
        "escaped JSON password leaked tail: {r_esc1}"
    );
    let esc3 = r#"{\\\"password\\\":\\\"multi word secret\\\",\\\"ok\\\":1}"#;
    let r_esc3 = redact_secrets_and_urls(esc3);
    assert!(
        !r_esc3.contains("multi") && !r_esc3.contains("secret") && r_esc3.contains("ok"),
        "triple-escaped JSON password leaked tail: {r_esc3}"
    );

    // 6. Env var secret names and zero-width obfuscation redact cleanly.
    let env_input = format!(
        "{}={} {}={}",
        "PGPASSWORD", "hunter2hunter2", "AWS_SECRET_ACCESS_KEY", "aws_demo_secret_99"
    );
    let r_env = redact_secrets_and_urls(&env_input);
    assert!(
        !r_env.contains("hunter2hunter2") && !r_env.contains("aws_demo_secret_99"),
        "env var secret leaked: {r_env}"
    );

    let zw = "pass\u{200B}word=zw_secret_123";
    let r_zw = inert_text(&redact_secrets_and_urls(zw));
    assert!(
        !r_zw.contains("zw_secret_123"),
        "zero-width obfuscated secret leaked after inert_text: {r_zw}"
    );
}

#[test]
fn pass2_simplified_access_rejects_removed_speculative_fields_and_bypasses() {
    let work = SourceNamespace::new("work").unwrap();
    let alice = Principal::parse_strict("member:alice-example").unwrap();
    let bob = Principal::parse_strict("member:bob-example").unwrap();
    let team_a = Principal::parse_strict("group:team-a").unwrap();

    // Defects #1 & #2 eliminated structurally: removed speculative fields are rejected by deny_unknown_fields.
    for removed_caller_json in [
        r#"{"strict_scoped_privacy":true}"#,
        r#"{"hide_private":false}"#,
        r#"{"restricted":false}"#,
        r#"{"owner_reads":true}"#,
        r#"{"actor":{"system":"slack","external_id":"U1","member":"alice-example"}}"#,
        r#"{"audience_kind_members":["bob-example"]}"#,
    ] {
        assert!(
            serde_json::from_str::<WireCallerAccess>(removed_caller_json).is_err(),
            "removed speculative WireCallerAccess field must be rejected: {removed_caller_json}"
        );
    }
    for removed_policy_json in [
        r#"{"privacy_relaxed":true}"#,
        r#"{"restricted":false}"#,
        r#"{"schema_version":352}"#,
        r#"{"serves":{"several":true,"from":"config","enforce":true}}"#,
    ] {
        assert!(
            serde_json::from_str::<RemotePolicy>(removed_policy_json).is_err(),
            "removed speculative RemotePolicy field must be rejected: {removed_policy_json}"
        );
    }

    // Defect #3a: single-caller identity with multiple member principals MUST fail closed (never OR-union).
    assert!(
        matches!(
            CallerAccess::from_wire(WireCallerAccess {
                identity: vec![alice.clone(), bob],
                ..WireCallerAccess::default()
            }),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "multiple member principals in single-caller identity must fail closed"
    );

    // Defect #3b: group-only and unbound identities ALWAYS clear lineage and private grants.
    let group_only = CallerAccess::from_wire(WireCallerAccess {
        identity: vec![team_a],
        lineage: true,
        private_readable_sources: vec![work.clone()],
        private_fact_sources: vec![work.clone()],
        remote_policy: Some(RemotePolicy {
            members_read_lineage: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    })
    .unwrap();
    assert!(!group_only.lineage);
    assert_eq!(
        group_only.private_readable_sources,
        Vec::<SourceNamespace>::new()
    );
    assert_eq!(
        group_only.private_fact_sources,
        Vec::<SourceNamespace>::new()
    );

    let unbound = CallerAccess::from_wire(WireCallerAccess {
        identity: Vec::new(),
        lineage: true,
        private_readable_sources: vec![work.clone()],
        private_fact_sources: vec![work.clone()],
        remote_policy: Some(RemotePolicy {
            members_read_lineage: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    })
    .unwrap();
    assert!(!unbound.lineage);
    assert_eq!(
        unbound.private_readable_sources,
        Vec::<SourceNamespace>::new()
    );
    assert_eq!(unbound.private_fact_sources, Vec::<SourceNamespace>::new());

    // serves_unknown=true also clears private grants for bound members.
    let serves_unknown_member = CallerAccess::from_wire(WireCallerAccess {
        identity: vec![alice.clone()],
        lineage: true,
        private_readable_sources: vec![work.clone()],
        private_fact_sources: vec![work],
        remote_policy: Some(RemotePolicy {
            members_read_lineage: true,
            serves_unknown: true,
            ..RemotePolicy::default()
        }),
        ..WireCallerAccess::default()
    })
    .unwrap();
    assert!(!serves_unknown_member.lineage);
    assert_eq!(
        serves_unknown_member.private_readable_sources,
        Vec::<SourceNamespace>::new()
    );
    assert_eq!(
        serves_unknown_member.private_fact_sources,
        Vec::<SourceNamespace>::new()
    );

    // Opus #2: remote owner=true with remote_policy=None MUST fail closed (no test-convenience bypass).
    assert!(
        matches!(
            CallerAccess::from_wire(WireCallerAccess {
                identity: vec![alice],
                owner: true,
                remote_policy: None,
                ..WireCallerAccess::default()
            }),
            Err(KernelError::UnauthorizedScope { .. })
        ),
        "remote owner=true without explicit remote_policy must fail closed"
    );
}

#[test]
fn pass2_redaction_normalize_first_urls_escaped_json_and_keys() {
    // Defect #4: C0, DEL, C1, soft hyphen, U+2028/U+2029, and zero-width chars cannot reassemble secrets.
    let reassembly_cases = [
        ("pass\x07word=ctrl_secret_1", "ctrl_secret_1"),
        ("Bear\x01er ctrl_secret_2", "ctrl_secret_2"),
        ("sk\u{0085}-ctrlsecret123456", "ctrlsecret123456"),
        ("pass\x7Fword=del_secret_3", "del_secret_3"),
        ("pass\u{00AD}word=shy_secret_4", "shy_secret_4"),
        ("password:\u{2028}linesep_secret_5", "linesep_secret_5"),
        ("postgres:\x01//u:p\x07w@example.com/prod", "pw"),
    ];
    for (raw, secret) in reassembly_cases {
        let out = inert_text(&redact_secrets_and_urls(raw));
        assert!(
            !out.contains(secret),
            "control/invisible char reassembled secret {secret:?}: {out:?}"
        );
    }

    // Defect #5: URL passwords containing quotes, backslashes, brackets, and query '@' preservation.
    let u_single = format!("err {}://{}:p'ss@example.com/prod", "postgres", "admin");
    let r_single = redact_secrets_and_urls(&u_single);
    assert!(!r_single.contains("p'ss"));
    assert!(r_single.contains("postgres://***@example.com/prod"));

    let u_double = format!(r#"err {}://{}:p"ss@example.com/prod"#, "postgres", "admin");
    let r_double = redact_secrets_and_urls(&u_double);
    assert!(!r_double.contains(r#"p"ss"#));
    assert!(r_double.contains("postgres://***@example.com/prod"));

    let u_esc = format!(
        r#"err {}://{}:my\"secret@example.com/prod"#,
        "postgres", "admin"
    );
    let r_esc = redact_secrets_and_urls(&u_esc);
    assert!(!r_esc.contains("secret"));
    assert!(r_esc.contains("postgres://***@example.com/prod"));

    let u_json_esc = format!(
        r#"{{\"url\":\"{}://{}:my\\\"pw@example.com/prod\",\"ok\":true}}"#,
        "postgres", "admin"
    );
    let r_json_esc = redact_secrets_and_urls(&u_json_esc);
    assert!(!r_json_esc.contains("pw"));
    assert!(r_json_esc.contains("postgres://***@example.com/prod"));
    assert!(r_json_esc.contains(r#"\"ok\":true"#));

    let u_query_at = format!("{}://{}:{}@example.com/a?b=@c", "https", "u", "pw_secret");
    let r_query_at = redact_secrets_and_urls(&u_query_at);
    assert_eq!(r_query_at, "https://***@example.com/a?b=@c");

    let u_public_query_at = "https://public.example.com/a?email=user@example.com";
    assert_eq!(
        redact_secrets_and_urls(u_public_query_at),
        u_public_query_at
    );

    // Defect #6: Debug-escaped JSON secrets with inner escaped quotes (bs=1 and bs=3) & spaces.
    let esc1_inner = r#"{\"password\":\"foo\\\"bar secret_99\",\"ok\":1}"#;
    let r_esc1_inner = redact_secrets_and_urls(esc1_inner);
    assert!(
        !r_esc1_inner.contains("foo") && !r_esc1_inner.contains("bar secret_99"),
        "bs=1 inner escaped quote leaked: {r_esc1_inner}"
    );
    assert!(
        r_esc1_inner.contains(r#"\"ok\":1"#),
        "bs=1 corrupted trailing field: {r_esc1_inner}"
    );

    let esc3_inner =
        r#"{\\\"password\\\":\\\"alpha \\\\\\\"beta\\\\\\\" secret_77\\\",\\\"ok\\\":1}"#;
    let r_esc3_inner = redact_secrets_and_urls(esc3_inner);
    assert!(
        !r_esc3_inner.contains("alpha") && !r_esc3_inner.contains("secret_77"),
        "bs=3 inner escaped quote leaked: {r_esc3_inner}"
    );
    assert!(r_esc3_inner.contains("ok"));

    // Defect #7: compact JSON bearer, Bearer:nospace, Authorization: Token, camelCase keys, Voyage pa-.
    let compact_bearer = r#"{"bearer":"compact_bearer_99"} Bearer:nospace_bearer_88 Bearer=eq_bearer_77 Authorization: Token auth_tok_66"#;
    let r_bearer = redact_secrets_and_urls(compact_bearer);
    for needle in [
        "compact_bearer_99",
        "nospace_bearer_88",
        "eq_bearer_77",
        "auth_tok_66",
    ] {
        assert!(
            !r_bearer.contains(needle),
            "bearer/token leaked {needle}: {r_bearer}"
        );
    }

    let camel = r#"{"accessToken":"tok_a1","refreshToken":"tok_r2","authToken":"tok_au3","clientSecret":"sec_c4","secretKey":"sec_k5","privateKey":"sec_p6","dbPassword":"pw_d7","secretAccessKey":"sec_a8","mySecretKey":"sec_m9","safeField":"keep_me"}"#;
    let r_camel = redact_secrets_and_urls(camel);
    for needle in [
        "tok_a1", "tok_r2", "tok_au3", "sec_c4", "sec_k5", "sec_p6", "pw_d7", "sec_a8", "sec_m9",
    ] {
        assert!(
            !r_camel.contains(needle),
            "camelCase key leaked {needle}: {r_camel}"
        );
    }
    assert!(
        r_camel.contains("keep_me"),
        "unrelated camelCase field corrupted: {r_camel}"
    );

    let voyage = format!("provider={}-{}", "pa", "voyage1234567890abcdef");
    let r_voyage = redact_secrets_and_urls(&voyage);
    assert!(
        !r_voyage.contains("voyage1234567890abcdef"),
        "Voyage pa- prefix leaked: {r_voyage}"
    );

    // Red Team #2: fullwidth brackets U+FF3B/U+FF3D normalized BEFORE redaction + '/' path delimiter.
    let fw_cases = [
        (
            "\u{FF3B}Bearer fw_secret_123456\u{FF3D}",
            "fw_secret_123456",
        ),
        (
            "\u{FF3B}sk-fwsecret1234567890\u{FF3D}",
            "fwsecret1234567890",
        ),
        (
            "\u{FF3B}pa-fwvoyage1234567890\u{FF3D}",
            "fwvoyage1234567890",
        ),
        (
            "https://example.com/v1/sk-pathsecret123456/status",
            "pathsecret123456",
        ),
        ("/var/log/pa-pathvoyage123456/out.txt", "pathvoyage123456"),
    ];
    for (raw, secret) in fw_cases {
        let out = inert_text(&redact_secrets_and_urls(raw));
        assert!(
            !out.contains(secret),
            "fullwidth bracket or '/' path delimiter bypassed redaction for {secret:?}: {out:?}"
        );
    }
    let path_redacted =
        redact_secrets_and_urls("https://example.com/v1/sk-pathsecret123456/status");
    assert_eq!(path_redacted, "https://example.com/v1/***/status");
}

#[test]
fn redteam3_supersession_chain_linear_time_and_cycle_parity() {
    let as_of = TimestampUs::new(10_000_000).unwrap();

    // 1. 5,000-node linear supersession chain resolves in O(N) to the single tip.
    let n = 5_000_u64;
    let mut chain = Vec::with_capacity(n as usize);
    for i in 1..=n {
        chain.push(FactRecord {
            id: FactId::new(i).unwrap(),
            entity_slug: None,
            claim: SafeText::new(format!("claim-{i}")).unwrap(),
            supersedes: (i > 1).then(|| FactId::new(i - 1).unwrap()),
            recorded_at: TimestampUs::new(i64::try_from(i * 10).unwrap()).unwrap(),
            valid_from: None,
            valid_until: None,
            withdrawn: false,
        });
    }
    let active = resolve_active_facts_with_chain(&chain, &[], as_of);
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, FactId::new(n).unwrap());

    // 2. Legacy 2-cycle (A -> B -> A): both superseded.
    let f_a = FactRecord {
        id: FactId::new(10).unwrap(),
        entity_slug: None,
        claim: SafeText::new("a").unwrap(),
        supersedes: Some(FactId::new(11).unwrap()),
        recorded_at: TimestampUs::new(100).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let f_b = FactRecord {
        id: FactId::new(11).unwrap(),
        entity_slug: None,
        claim: SafeText::new("b").unwrap(),
        supersedes: Some(FactId::new(10).unwrap()),
        recorded_at: TimestampUs::new(200).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    assert_eq!(
        resolve_active_facts_with_chain(&[f_a, f_b], &[], as_of),
        Vec::new()
    );

    // 3. 3-cycle with hidden intermediate (A -> B -> C -> A, only A and B authorized): both superseded.
    let c_a = FactRecord {
        id: FactId::new(20).unwrap(),
        entity_slug: None,
        claim: SafeText::new("ca").unwrap(),
        supersedes: Some(FactId::new(21).unwrap()),
        recorded_at: TimestampUs::new(100).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let c_b = FactRecord {
        id: FactId::new(21).unwrap(),
        entity_slug: None,
        claim: SafeText::new("cb").unwrap(),
        supersedes: Some(FactId::new(22).unwrap()),
        recorded_at: TimestampUs::new(200).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let links = vec![(FactId::new(22).unwrap(), FactId::new(20).unwrap())];
    assert_eq!(
        resolve_active_facts_with_chain(&[c_a, c_b], &links, as_of),
        Vec::new()
    );

    // 4. Self-loop (S -> S): does not self-supersede.
    let f_self = FactRecord {
        id: FactId::new(30).unwrap(),
        entity_slug: None,
        claim: SafeText::new("self").unwrap(),
        supersedes: Some(FactId::new(30).unwrap()),
        recorded_at: TimestampUs::new(100).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let self_active = resolve_active_facts_with_chain(&[f_self], &[], as_of);
    assert_eq!(self_active.len(), 1);
    assert_eq!(self_active[0].id, FactId::new(30).unwrap());

    // 5. Lasso (A -> B -> C -> B, A and C authorized, B hidden): A remains active, C is superseded.
    let l_a = FactRecord {
        id: FactId::new(40).unwrap(),
        entity_slug: None,
        claim: SafeText::new("la").unwrap(),
        supersedes: Some(FactId::new(41).unwrap()),
        recorded_at: TimestampUs::new(100).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let l_c = FactRecord {
        id: FactId::new(42).unwrap(),
        entity_slug: None,
        claim: SafeText::new("lc").unwrap(),
        supersedes: Some(FactId::new(41).unwrap()),
        recorded_at: TimestampUs::new(200).unwrap(),
        valid_from: None,
        valid_until: None,
        withdrawn: false,
    };
    let lasso_links = vec![(FactId::new(41).unwrap(), FactId::new(42).unwrap())];
    let lasso_active = resolve_active_facts_with_chain(&[l_a, l_c], &lasso_links, as_of);
    assert_eq!(lasso_active.len(), 1);
    assert_eq!(lasso_active[0].id, FactId::new(40).unwrap());
}

#[test]
fn adv1_backtick_angle_pipe_delimiters_and_base64_eyj_slash() {
    // Adversarial-native #1: serde_json deny_unknown_fields wraps rejected keys/variants in backticks;
    // angle brackets and pipes also appear in diagnostic logs.
    let cases = [
        (
            "unknown field `sk-proj-secret1234567890`, expected one of ...",
            "secret1234567890",
        ),
        (
            "unknown variant `ghp_backtickpat123456789`, expected ...",
            "backtickpat123456789",
        ),
        (
            "unknown field `pa-backtickvoyage123456`, expected ...",
            "backtickvoyage123456",
        ),
        (
            "unknown field `Bearer backtick_bearer_tok99`, expected ...",
            "backtick_bearer_tok99",
        ),
        (
            "header <sk-anglekey1234567890> | <Bearer angle_bearer_88> | `Authorization`: Basic angle_basic_77",
            "anglekey1234567890",
        ),
        (
            "header <sk-anglekey1234567890> | <Bearer angle_bearer_88> | `Authorization`: Basic angle_basic_77",
            "angle_bearer_88",
        ),
        (
            "header <sk-anglekey1234567890> | <Bearer angle_bearer_88> | `Authorization`: Basic angle_basic_77",
            "angle_basic_77",
        ),
        (
            "kv `password`: backtick_kv_secret_55|next",
            "backtick_kv_secret_55",
        ),
        // Backtick-quoted, double-backtick, escaped-backtick, hash-rocket (=>), pipe, and angle-wrapped values.
        ("password: `backtick_val_pass_01`", "backtick_val_pass_01"),
        ("password=`backtick_val_pass_02`", "backtick_val_pass_02"),
        (
            "{`password`: `backtick_val_pass_03`}",
            "backtick_val_pass_03",
        ),
        ("password=``double_bt`pass_04``", "pass_04"),
        (r"password=\`esc_bt_pass_05\`", "esc_bt_pass_05"),
        (
            "Authorization: Bearer `opaque_bt_bearer_01`",
            "opaque_bt_bearer_01",
        ),
        ("Bearer: `opaque_bt_bearer_02`", "opaque_bt_bearer_02"),
        (
            "Authorization: Basic `opaque_bt_basic_01`",
            "opaque_bt_basic_01",
        ),
        (
            "Authorization: Token `opaque_bt_token_01`",
            "opaque_bt_token_01",
        ),
        (
            "Authorization: Api-Key `opaque_bt_apikey_01`",
            "opaque_bt_apikey_01",
        ),
        ("api_key=>hashrocket_val_01", "hashrocket_val_01"),
        (r#""password"=>"hashrocket_val_02""#, "hashrocket_val_02"),
        ("token=|pipe_prefixed_val_01", "pipe_prefixed_val_01"),
        ("Bearer |pipe_prefixed_bearer_01", "pipe_prefixed_bearer_01"),
        ("Bearer >gt_prefixed_bearer_01", "gt_prefixed_bearer_01"),
        ("Bearer <lt_wrapped_bearer_01>", "lt_wrapped_bearer_01"),
        (
            "Authorization: Basic |pipe_prefixed_basic_01",
            "pipe_prefixed_basic_01",
        ),
        // Symmetric < / > / | boundaries on Bearer, Authorization, and kv keys.
        ("<tag>Bearer test_tok_0001</tag>", "test_tok_0001"),
        (
            "<auth>Bearer secret_a_01</auth><auth>Bearer secret_b_02</auth>",
            "secret_b_02",
        ),
        (
            "<auth>Bearer </auth><auth>Bearer secret_after_empty_03</auth>",
            "secret_after_empty_03",
        ),
        // Mid-token |, <, >, and backtick inside real secrets (Laravel Sanctum id|token, libpq passwords).
        (
            "Authorization: Bearer 1|SanctumTokenTail0123456789",
            "SanctumTokenTail0123456789",
        ),
        ("Bearer 42|PlainTextTokenTail99", "PlainTextTokenTail99"),
        ("password=P@ss|w0rd_tail_secret host=db", "w0rd_tail_secret"),
        ("password=abc<def>ghi_tail_secret", "ghi_tail_secret"),
        ("password=pass123>tail_secret_x", "tail_secret_x"),
        ("password=abc`def_tail_secret", "def_tail_secret"),
        ("api_key=abc|tail_0000_0000", "tail_0000_0000"),
        ("secret: a`b`c_tail_secret_77", "c_tail_secret_77"),
        ("Authorization: Basic dXNlcjpw|YXNzd29yZA", "YXNzd29yZA"),
        // Spaced separators, hash-rocket (=>), closing scheme wrappers, and even-backslash escaped backticks.
        ("Bearer =>hr_bearer_01", "hr_bearer_01"),
        ("Bearer => hr_bearer_02", "hr_bearer_02"),
        ("Bearer = `spaced_eq_bt_03`", "spaced_eq_bt_03"),
        ("Bearer =<spaced_eq_lt_04>", "spaced_eq_lt_04"),
        ("Bearer =|spaced_eq_pipe_05|", "spaced_eq_pipe_05"),
        ("Bearer = spaced_eq_06", "spaced_eq_06"),
        ("Bearer : spaced_colon_07", "spaced_colon_07"),
        ("Authorization: Basic =>hr_basic_01", "hr_basic_01"),
        ("Authorization: Basic => hr_basic_02", "hr_basic_02"),
        ("Authorization: Basic=> hr_basic_03", "hr_basic_03"),
        ("Authorization: Token => hr_token_04", "hr_token_04"),
        ("Authorization: Api-Key => hr_apikey_05", "hr_apikey_05"),
        ("Authorization: <Basic> closed_angle_01", "closed_angle_01"),
        ("Authorization: `Basic` closed_bt_02", "closed_bt_02"),
        ("Authorization: |Basic| closed_pipe_03", "closed_pipe_03"),
        (
            "Authorization: <Basic>: closed_angle_colon_04",
            "closed_angle_colon_04",
        ),
        (r"password=\\`dbl_esc_kv_01\\`", "dbl_esc_kv_01"),
        (r"Bearer \\`dbl_esc_bearer_02\\`", "dbl_esc_bearer_02"),
        (
            r"Authorization: Basic \\`dbl_esc_basic_03\\`",
            "dbl_esc_basic_03",
        ),
        (
            "<Authorization>: Basic xml_wrapped_basic_01",
            "xml_wrapped_basic_01",
        ),
        (
            "Authorization: <Basic xml_scheme_basic_02>",
            "xml_scheme_basic_02",
        ),
        (
            "Authorization: |Basic pipe_scheme_basic_03|",
            "pipe_scheme_basic_03",
        ),
        ("<password>: xml_key_secret_01", "xml_key_secret_01"),
        ("|password|: pipe_key_secret_02", "pipe_key_secret_02"),
        // Pass 2 red-team #2: standard RFC 4648 base64 JSON starting with 'eyJ' containing '/'
        // before offset 12 must not truncate or skip redaction.
        (
            "blob eyJrZXkiOiI/Pz9zdXBlcl9zZWNyZXRfdG9rZW5fMTIzNDUifQ",
            "Pz9zdXBlcl9zZWNyZXRfdG9rZW5fMTIzNDUifQ",
        ),
    ];
    for (raw, leaked) in cases {
        let out = inert_text(&redact_secrets_and_urls(raw));
        assert!(
            !out.contains(leaked),
            "delimiter/eyJ bypass leaked {leaked:?} in: {out:?}"
        );
    }

    // Empty closing backtick/pipe/angle framing must not swallow trailing error context.
    let empty_bt = inert_text(&redact_secrets_and_urls(
        "unknown field `Bearer `, expected `echo`",
    ));
    assert!(
        empty_bt.contains("expected `echo`"),
        "closing backtick swallowed error framing: {empty_bt:?}"
    );
    let empty_pipe = inert_text(&redact_secrets_and_urls("|Bearer | next_field"));
    assert!(
        empty_pipe.contains("next_field"),
        "closing pipe swallowed trailing context: {empty_pipe:?}"
    );
}

#[test]
fn stage1_b1_key_backup_aead_redaction() {
    let cases = [
        (
            "unknown flag '--key=supersecret_key_01'",
            "supersecret_key_01",
        ),
        ("backup_key=backup_secret_02 next", "backup_secret_02"),
        ("aead_key=aead_secret_03 next", "aead_secret_03"),
        ("GBRAIN_BACKUP_KEY=gb_backup_04", "gb_backup_04"),
        (r#"{"key":"json_key_secret_05"}"#, "json_key_secret_05"),
        ("--backup-key=dash_backup_06", "dash_backup_06"),
        ("--aead-key=dash_aead_07", "dash_aead_07"),
        ("X-Secret-Key: hdr_sec_08", "hdr_sec_08"),
        ("X-Access-Key: hdr_acc_09", "hdr_acc_09"),
        ("X-Private-Key: hdr_prv_10", "hdr_prv_10"),
        ("X-Signing-Key: hdr_sgn_11", "hdr_sgn_11"),
        ("X-Encryption-Key: hdr_enc_12", "hdr_enc_12"),
        ("X-Auth-Key: hdr_auth_13", "hdr_auth_13"),
        ("SUPABASE_SERVICE_ROLE_KEY=supa_srv_14", "supa_srv_14"),
        ("auth_key=auth_eq_15", "auth_eq_15"),
        ("hmacKey: hmac_camel_16", "hmac_camel_16"),
        ("`key`: backtick_key_17", "backtick_key_17"),
        ("CUSTOM_DEPLOY_KEY=custom_env_18", "custom_env_18"),
    ];
    for (raw, leaked) in cases {
        let out = inert_text(&redact_secrets_and_urls(raw));
        assert!(
            !out.contains(leaked),
            "key redaction leaked {leaked:?} in: {out:?}"
        );
    }
}

#[test]
fn stage1_b_privacy_pg_fact_normalize_24_golden_vectors() {
    // 24 exact PostgreSQL golden vectors from test/fact-fingerprint-search-path.test.ts.
    let golden: [(&str, &str); 24] = [
        ("Alice works at Acme.", "alice works at acme"),
        ("alice works at acme", "alice works at acme"),
        ("ALICE   WORKS\tAT\nACME!!", "alice works at acme"),
        ("  leading and trailing  ", "leading and trailing"),
        ("Uses C++ and C#, not C.", "uses c++ and c# not c"),
        ("Prefers F# over F.", "prefers f# over f"),
        ("Ships .NET 8 and Node.js 22", "ships .net 8 and node.js 22"),
        ("Version 3.5 shipped...", "version 3.5 shipped"),
        ("Ends with dots...", "ends with dots"),
        (
            "Wait\u{2014}what? \u{201c}Quoted\u{201d} \u{2018}single\u{2019} \u{00ab}guillemets\u{00bb} \u{2039}one\u{203a}",
            "wait what quoted single guillemets one",
        ),
        (
            "Tabs\tand\u{00a0}nbsp\u{2003}em space",
            "tabs and\u{00a0}nbsp em space",
        ),
        (
            "Ellipsis\u{2026} and bullet \u{2022} and middot \u{00b7}",
            "ellipsis and bullet and middot",
        ),
        (
            "\u{00a1}Hola! \u{00bf}Qu\u{00e9} tal?",
            "hola qu\u{00e9} tal",
        ),
        (
            "\u{00dc}n\u{00ef}c\u{00f6}d\u{00e9} Stra\u{00df}e \u{00c6}\u{00d8}\u{00c5}",
            "\u{00fc}n\u{00ef}c\u{00f6}d\u{00e9} stra\u{00df}e \u{00e6}\u{00f8}\u{00e5}",
        ),
        ("Mixed CASE \u{0130}stanbul", "mixed case istanbul"),
        ("a.b.c. d", "a.b.c d"),
        ("trailing dot.", "trailing dot"),
        ("x", "x"),
        ("Under_score and back\\slash", "under score and back slash"),
        (
            "Apostrophe's and \"double\" quotes",
            "apostrophe s and double quotes",
        ),
        ("line one\r\nline two", "line one line two"),
        ("multi   spaces    inside", "multi spaces inside"),
        ("emoji \u{1f389} party", "emoji \u{1f389} party"),
        ("", ""),
    ];
    for (claim, expected_norm) in golden {
        assert_eq!(
            normalize_claim_fingerprint(claim),
            expected_norm,
            "PG normalize mismatch for {claim:?}"
        );
    }
    // Non-secret diagnostic text mentioning *_key: must NOT be mangled.
    let diag = "invalid argument 'policy_key': not allowed";
    assert_eq!(redact_secrets_and_urls(diag), diag);
    assert_eq!(
        redact_secrets_and_urls("invalid argument 'api_route_key': missing"),
        "invalid argument 'api_route_key': missing"
    );
    // parse_withdrawn_tag boundaries (16-hex, 64-hex, uppercase, invalid).
    assert_eq!(
        gbrain_next_domain::parse_withdrawn_tag("[WITHDRAWN:5BE373E2AF3711A7]"),
        Some("5be373e2af3711a7".to_owned())
    );
    let h64 = "a".repeat(64);
    assert_eq!(
        gbrain_next_domain::parse_withdrawn_tag(&format!("[withdrawn:{h64}]")),
        Some(h64)
    );
    assert_eq!(
        gbrain_next_domain::parse_withdrawn_tag("[withdrawn:1234]"),
        None
    );
    assert_eq!(
        gbrain_next_domain::parse_withdrawn_tag("[withdrawn:zzzzzzzzzzzzzzzz]"),
        None
    );
    assert_eq!(
        gbrain_next_domain::normalize_lowered_claim("  a.b,  c! "),
        "a.b c"
    );
}
