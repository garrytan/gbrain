#![forbid(unsafe_code)]

use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, inspect_backup_manifest,
    restore_store_encrypted,
};
use gbrain_stage1::bench;
use gbrain_stage1::downgrade::{DowngradeOptions, downgrade_store_to_v1, verify_v1_store};
use gbrain_stage1::engine::{
    EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode, QueryRequest,
    make_unit_fp16_vector,
};
use gbrain_stage1::http::{FairHttpServer, HttpQuerySample, HttpServerConfig};
use gbrain_stage1::uds::{FairUdsServer, UdsClient, UdsRequest, UdsServerConfig};
use gbrain_meta_graph::{AclPolicyRule, EMB_READY};
use gbrain_vector::DIM;
use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn usage() {
    eprintln!(
        "gbrain-stage1 — Integrated Pure-Safe Rust Stage 1 Engine (1A+1B+2A+3A)\n\
         \n\
         CLI Commands (for direct use & external verification):\n\
           gbrain-stage1 build --db <dir> [--data <cohere_dir>] [--scale 100k|782k]\n\
           gbrain-stage1 serve --db <dir> [--uds <sock>] [--http 127.0.0.1:<port>] [--allow-non-loopback] [--query-pool <json>] [--read-workers N] [--write-workers N] [--fp16-cache-mb N] [--disable-fair-queue]\n\
           gbrain-stage1 compact --db <dir> [--tier2] [--rate-mbps N]\n\
           gbrain-stage1 sr1-adapter --dir <dir> --writers <W> --ops <N> [--profile lex|full] [--inject-cycle-every N]\n\
           gbrain-stage1 query --db <dir> [--uds <sock>] --text <q> [--mode hybrid|lexical|vector] [--top-k N] [--type-id N] [--caller ID] [--vector-seed N]\n\
           gbrain-stage1 put --db <dir> [--uds <sock>] --slug <slug> --body <text> [--title <t>] [--type <t>] [--acl-ref N] [--slot N] [--vector-seed N] [--request-id ID]\n\
           gbrain-stage1 delete --db <dir> [--uds <sock>] --slot <N> [--request-id ID]\n\
           gbrain-stage1 purge --db <dir> [--uds <sock>] --slot <N> [--request-id ID]\n\
           gbrain-stage1 set-acl --db <dir> [--uds <sock>] --acl-ref <N> [--public] [--principals a,b] [--slots 1,2]\n\
           gbrain-stage1 retract-fact --db <dir> [--uds <sock>] --claim <text> [--subject S] [--purge]\n\
           gbrain-stage1 verify --db <dir>\n\
           gbrain-stage1 backup --db <dir> --backup <dir> [--key-file <path> | --key-env <VAR> | --key-hex <hex>] [--authoritative-only] [--out <json>]\n\
           gbrain-stage1 restore --backup <dir> --target <dir> [--key-file <path> | --key-env <VAR> | --key-hex <hex>] [--rebuild-indexes] [--no-verify] [--out <json>]\n\
           gbrain-stage1 inspect-backup --backup <dir> [--key-file <path> | --key-env <VAR> | --key-hex <hex>] [--out <json>]\n\
           gbrain-stage1 export-delta --db <dir> --since-lsn <N> [--out <json>]\n\
           gbrain-stage1 downgrade --to-v1 --db <v2-dir> --out <v1-dir> [--allow-drop-v2-only] [--no-verify] [--receipt-out <json>]\n\
           gbrain-stage1 verify-v1 --db <v1-dir> [--out <json>]\n\
           gbrain-stage1 sigkill-worker --db <dir> --failpoint <name>\n\
         \n\
         Benchmark Commands:\n\
           gbrain-stage1 bench sr1 --mount <ext4_dir> --dev <loop0> --out <json> [--engine-sha <sha>]\n\
           gbrain-stage1 bench sr2-warm --data <cohere_dir> --db <dir> --out <json> [--engine-sha <sha>]\n\
           gbrain-stage1 bench sr2-cold --data <cohere_dir> --db <dir> --out <json>\n\
           gbrain-stage1 bench sr3 --work <dir> --out <json> [--engine-sha <sha>]\n\
           gbrain-stage1 bench sr4 --db <dir> --data <cohere_dir> --sock-dir <dir> --out <json> [--secs 300] [--engine-sha <sha>]\n\
           gbrain-stage1 bench scale782k-build --data <cohere_dir> --db <dir> --out <json>\n\
           gbrain-stage1 bench scale782k-cold --data <cohere_dir> --db <dir> --out <json>"
    );
}

fn arg_val(args: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag && i + 1 < args.len() {
            return Some(args[i + 1].clone());
        }
        i += 1;
    }
    None
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn self_binary_sha256() -> String {
    use sha2::{Digest, Sha256};
    if let Ok(exe) = std::env::current_exe()
        && let Ok(bytes) = std::fs::read(&exe) {
            let mut h = Sha256::new();
            h.update(&bytes);
            let dig = h.finalize();
            let mut hex = String::with_capacity(64);
            for b in dig {
                use std::fmt::Write as _;
                let _ = write!(&mut hex, "{b:02x}");
            }
            return hex;
        }
    "unknown".to_string()
}

fn write_json_out(out_path: Option<String>, val: &impl serde::Serialize) -> io::Result<()> {
    let raw = serde_json::to_string_pretty(val).map_err(|e| io::Error::other(e.to_string()))?;
    if let Some(p) = out_path {
        if let Some(parent) = Path::new(&p).parent()
            && !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        std::fs::write(&p, &raw)?;
    }
    println!("{raw}");
    Ok(())
}

fn resolve_backup_key(rest: &[String]) -> io::Result<BackupKey> {
    if let Some(kf) = arg_val(rest, "--key-file") {
        return BackupKey::from_file(Path::new(&kf));
    }
    if let Some(kh) = arg_val(rest, "--key-hex") {
        return BackupKey::from_hex(&kh);
    }
    let env_name = arg_val(rest, "--key-env").unwrap_or_else(|| "GBRAIN_BACKUP_KEY_HEX".to_string());
    let val = std::env::var(&env_name).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("missing backup key: pass --key-file, --key-hex, or set {env_name}"),
        )
    })?;
    BackupKey::from_hex(&val)
}

fn parse_mode(s: Option<&str>) -> QueryMode {
    match s.unwrap_or("hybrid").to_ascii_lowercase().as_str() {
        "lexical" | "bm25" => QueryMode::Lexical,
        "vector" | "vec" => QueryMode::Vector,
        _ => QueryMode::Hybrid,
    }
}

fn main() {
    if let Err(e) = run_cli() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn run_cli() -> io::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        usage();
        return Ok(());
    }
    let cmd = args[1].as_str();
    let rest = &args[2..];

    match cmd {
        "-h" | "--help" | "help" => {
            usage();
            Ok(())
        }
        "build" => {
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
            let scale = arg_val(rest, "--scale").unwrap_or_else(|| "empty".into());
            if scale == "empty" && arg_val(rest, "--data").is_none() {
                let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                    .map_err(|e| io::Error::other(e.to_string()))?;
                let info = engine.verify_integrity()?;
                write_json_out(arg_val(rest, "--out"), &info)
            } else {
                let data = PathBuf::from(arg_val(rest, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                if scale == "782k" {
                    let rep = bench::scale782k::run_scale782k_build(&data, &db)?;
                    write_json_out(arg_val(rest, "--out"), &rep)
                } else {
                    let (_, fx) = bench::corpus::build_100k_integrated_store(&data, &db, EngineOpenConfig::default())?;
                    write_json_out(arg_val(rest, "--out"), &fx)
                }
            }
        }
        "serve" => {
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
            let uds_opt = arg_val(rest, "--uds").map(PathBuf::from);
            let http_opt = arg_val(rest, "--http");
            if uds_opt.is_none() && http_opt.is_none() {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "serve requires --uds <sock> and/or --http <host:port>"));
            }
            let read_workers: usize = arg_val(rest, "--read-workers").and_then(|s| s.parse().ok()).unwrap_or(16);
            let write_workers: usize = arg_val(rest, "--write-workers").and_then(|s| s.parse().ok()).unwrap_or(12);
            let fp16_cache_mb: usize = arg_val(rest, "--fp16-cache-mb").and_then(|s| s.parse().ok()).unwrap_or(32).min(64);
            let disable_fair_queue = has_flag(rest, "--disable-fair-queue");
            let allow_non_loopback = has_flag(rest, "--allow-non-loopback");
            let query_pool_path = arg_val(rest, "--query-pool");
            let duration_secs: Option<u64> = arg_val(rest, "--duration-secs").and_then(|s| s.parse().ok());
            let custom_queries: Option<Vec<HttpQuerySample>> =
                if let Some(ref qp) = query_pool_path {
                    let raw = std::fs::read_to_string(qp)?;
                    #[derive(serde::Deserialize)]
                    struct QPoolItem {
                        text: String,
                        vector: Vec<f32>,
                    }
                    let items: Vec<QPoolItem> = serde_json::from_str(&raw)
                        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
                    let mut out = Vec::with_capacity(items.len());
                    for it in items {
                        if it.vector.len() == DIM {
                            let mut arr = [0.0_f32; DIM];
                            arr.copy_from_slice(&it.vector);
                            let fp16 = gbrain_vector::encode_f32_slice_to_fp16(&arr);
                            out.push((it.text, arr, fp16));
                        }
                    }
                    Some(out)
                } else {
                    None
                };

            let open_cfg = EngineOpenConfig {
                fp16_cache_mb,
                ..Default::default()
            };
            let engine = IntegratedEngine::open_or_create(&db, open_cfg)
                .map_err(|e| io::Error::other(e.to_string()))?;

            let uds_server = if let Some(ref uds) = uds_opt {
                let mut srv_cfg = UdsServerConfig::default_at(uds);
                srv_cfg.read_workers = read_workers;
                srv_cfg.write_workers = write_workers;
                srv_cfg.disable_fair_queue = disable_fair_queue;
                Some(FairUdsServer::start(std::sync::Arc::clone(&engine), srv_cfg)?)
            } else {
                None
            };

            let http_server = if let Some(ref addr) = http_opt {
                let mut hcfg = HttpServerConfig::default_at(addr);
                hcfg.read_workers = read_workers;
                hcfg.write_workers = write_workers;
                hcfg.disable_fair_queue = disable_fair_queue;
                hcfg.allow_non_loopback = allow_non_loopback;
                hcfg.custom_queries = custom_queries;
                Some(FairHttpServer::start(std::sync::Arc::clone(&engine), hcfg)?)
            } else {
                None
            };

            println!(
                "{}",
                serde_json::json!({
                    "status": "listening",
                    "uds": uds_opt.as_ref().map(|p| p.display().to_string()),
                    "http": http_server.as_ref().map(|h| h.bound_addr.clone()),
                    "fp16_cache_mb": fp16_cache_mb,
                    "read_workers": read_workers,
                    "write_workers": write_workers,
                    "disable_fair_queue": disable_fair_queue
                })
            );
            use std::io::Write;
            let _ = io::stdout().flush();

            if let Some(secs) = duration_secs {
                std::thread::sleep(Duration::from_secs(secs));
                if let Some(s) = http_server { s.stop(); }
                if let Some(s) = uds_server { s.stop(); }
            } else {
                loop {
                    std::thread::sleep(Duration::from_secs(3600));
                }
            }
            Ok(())
        }
        "compact" => {
            let db = PathBuf::from(
                arg_val(rest, "--db")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?,
            );
            let tier2 = has_flag(rest, "--tier2");
            let rate_mbps: u64 = arg_val(rest, "--rate-mbps")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            if tier2 {
                let stats = engine
                    .compact_tier2(rate_mbps.saturating_mul(1024 * 1024))
                    .map_err(|e| io::Error::other(e.to_string()))?;
                write_json_out(
                    arg_val(rest, "--out"),
                    &serde_json::json!({
                        "ok": true,
                        "tier": 2,
                        "bm25_segments_after": engine.bm25.segment_count(),
                        "stats": stats,
                    }),
                )
            } else {
                let (mgen, lsn) = engine
                    .compact_and_checkpoint(false)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                write_json_out(
                    arg_val(rest, "--out"),
                    &serde_json::json!({
                        "ok": true,
                        "tier": 1,
                        "manifest_gen": mgen,
                        "checkpoint_lsn": lsn.get(),
                        "bm25_segments_after": engine.bm25.segment_count(),
                    }),
                )
            }
        }
        "sr1-adapter" => {
            use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};
            use gbrain_wal::{WalConfig, WalError};
            let dir = PathBuf::from(arg_val(rest, "--dir").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --dir"))?);
            let writers: usize = arg_val(rest, "--writers").and_then(|s| s.parse().ok()).unwrap_or(1);
            let ops_per_writer: usize = arg_val(rest, "--ops").and_then(|s| s.parse().ok()).unwrap_or(32);
            let profile = arg_val(rest, "--profile").unwrap_or_else(|| "lex".into());
            let inject_cycle_every: usize = arg_val(rest, "--inject-cycle-every")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let include_vec = profile == "full";
            let total_writes = writers * ops_per_writer;

            // Size WAL segment proportionally to batch size so cold-directory single-run adapters
            // never over-preallocate 32 MiB for a 32-op window!
            let est_bytes = if include_vec {
                ((total_writes as u64) * 8192 + 65_536).next_multiple_of(65_536).max(262_144)
            } else {
                ((total_writes as u64) * 1024 + 16_384).next_multiple_of(65_536).max(65_536)
            };
            let cfg = EngineOpenConfig {
                wal: WalConfig {
                    segment_bytes: est_bytes,
                    gc_max_wait_ms: if writers > 1 { 2 } else { 0 },
                    gc_max_ops: 64,
                    preallocate: true,
                    ..Default::default()
                },
                ..Default::default()
            };
            let engine = IntegratedEngine::open_or_create(&dir, cfg)
                .map_err(|e| io::Error::other(e.to_string()))?;
            let (_, sample_vec) = make_unit_fp16_vector(4242);

            let (persisted, invalid_isolated, other_errors, logical_bytes): (usize, usize, usize, usize) =
                std::thread::scope(|sc| {
                    let mut hs = Vec::with_capacity(writers);
                    for w in 0..writers {
                        let eng = std::sync::Arc::clone(&engine);
                        let sv = sample_vec.clone();
                        hs.push(sc.spawn(move || {
                            let mut ok_cnt = 0_usize;
                            let mut inv_cnt = 0_usize;
                            let mut err_cnt = 0_usize;
                            let mut lbytes = 0_usize;
                            for i in 0..ops_per_writer {
                                let gid = (w * ops_per_writer + i) as u32;
                                let force_cycle = inject_cycle_every > 0
                                    && (gid as usize).is_multiple_of(inject_cycle_every);
                                let body = format!(
                                    "Stage1 SR1 adapter page {gid} with deterministic lexical tokens tok{gid} bucket{} payload.",
                                    gid % 31
                                );
                                let edges: Vec<PackedEdgeDelta> = (0..9_u32)
                                    .map(|k| PackedEdgeDelta {
                                        src_slot: gid,
                                        dst_slot: if k == 8 && force_cycle {
                                            gid // explicit self-supersedes cycle for OBS-03 positive control
                                        } else {
                                            (gid.wrapping_mul(31).wrapping_add(k * 997 + 17)) % 100_000
                                        },
                                        kind: if k == 8 { LinkKind::Supersedes } else { LinkKind::WikiLink },
                                        op: EdgeDeltaOp::Add,
                                    })
                                    .collect();
                                let chunks = if include_vec {
                                    lbytes += body.len() + 64 + edges.len() * 10 + 2048;
                                    vec![(0, 0, EMB_READY, body.clone(), Some(sv.clone()))]
                                } else {
                                    lbytes += body.len() + 64 + edges.len() * 10;
                                    vec![(0, 0, EMB_READY, body.clone(), None)]
                                };
                                match eng.put_page(PutPageInput {
                                    dense_slot: Some(gid),
                                    page_id: Some(u64::from(gid) + 1),
                                    source_id: "default".into(),
                                    slug: format!("sr1-adapt/p-{gid}"),
                                    title: format!("Page {gid}"),
                                    page_type: "type-000".into(),
                                    body,
                                    acl_ref: 0,
                                    is_public_world: true,
                                    member_owner_id: None,
                                    chunks,
                                    edge_deltas: edges,
                                    request_id: Some(format!("sr1a-{gid}")),
                                }) {
                                    Ok(_) => ok_cnt += 1,
                                    // OBS-03: classify WalError::InvalidOp (e.g. Supersedes cycle rejection)
                                    // strictly as invalid_isolated rather than lost_updates / other_error!
                                    Err(WalError::InvalidOp(_)) => inv_cnt += 1,
                                    Err(_) => err_cnt += 1,
                                }
                            }
                            (ok_cnt, inv_cnt, err_cnt, lbytes)
                        }));
                    }
                    let mut p = 0;
                    let mut inv = 0;
                    let mut oth = 0;
                    let mut lb = 0;
                    for h in hs {
                        let (a, b, c, d) = h.join().unwrap();
                        p += a;
                        inv += b;
                        oth += c;
                        lb += d;
                    }
                    (p, inv, oth, lb)
                });

            engine
                .compact_and_checkpoint(false)
                .map_err(|e| io::Error::other(e.to_string()))?;

            println!(
                "{}",
                serde_json::json!({
                    "total_writes": total_writes,
                    "valid_persisted": persisted,
                    "invalid_isolated": invalid_isolated,
                    "other_errors": other_errors,
                    "lost_updates": total_writes.saturating_sub(persisted + invalid_isolated),
                    "logical_bytes_per_write": logical_bytes / total_writes.max(1)
                })
            );
            Ok(())
        }
        "query" => {
            let text = arg_val(rest, "--text");
            let mode = parse_mode(arg_val(rest, "--mode").as_deref());
            let top_k: usize = arg_val(rest, "--top-k").and_then(|s| s.parse().ok()).unwrap_or(10);
            let type_id: Option<u32> = arg_val(rest, "--type-id").and_then(|s| s.parse().ok());
            let source_id: Option<u32> = arg_val(rest, "--source-id").and_then(|s| s.parse().ok());
            let caller_id = arg_val(rest, "--caller");
            let qvec: Option<[f32; DIM]> = arg_val(rest, "--vector-seed")
                .and_then(|s| s.parse::<u64>().ok())
                .map(|seed| make_unit_fp16_vector(seed).0);

            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-query".into(),
                    client_id: "cli".into(),
                    op: "query".into(),
                    caller_id,
                    text,
                    vector: qvec.map(|v| v.to_vec()),
                    mode: Some(mode),
                    top_k: Some(top_k),
                    type_id,
                    source_id,
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }

            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let mut open_cfg = EngineOpenConfig::default();
            if has_flag(rest, "--readonly") {
                open_cfg.wal.read_only = true;
            }
            let engine = IntegratedEngine::open_or_create(&db, open_cfg)
                .map_err(|e| io::Error::other(e.to_string()))?;
            let res = engine.query(&QueryRequest {
                text,
                vector: qvec,
                mode,
                top_k,
                caller_id: caller_id.clone(),
                type_id,
                source_id,
                public_world_idf: caller_id.is_some(),
                ..Default::default()
            })?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({
                    "lsn": res.snapshot_lsn.get(),
                    "used_exact_fallback": res.used_exact_vector_fallback,
                    "clusters_probed": res.clusters_probed,
                    "fp16_preads_delta": res.fp16_preads_delta,
                    "hits": res.hits,
                }),
            )
        }
        "put" => {
            let slug = arg_val(rest, "--slug").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --slug"))?;
            let body = arg_val(rest, "--body").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --body"))?;
            let title = arg_val(rest, "--title").unwrap_or_else(|| slug.clone());
            let page_type = arg_val(rest, "--type").unwrap_or_else(|| "type-000".into());
            let acl_ref: u32 = arg_val(rest, "--acl-ref").and_then(|s| s.parse().ok()).unwrap_or(0);
            let dense_slot: Option<u32> = arg_val(rest, "--slot").and_then(|s| s.parse().ok());
            let request_id = arg_val(rest, "--request-id");
            let vec_opt = arg_val(rest, "--vector-seed")
                .and_then(|s| s.parse::<u64>().ok())
                .map(make_unit_fp16_vector);

            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-put".into(),
                    client_id: "cli".into(),
                    op: "put".into(),
                    dense_slot,
                    slug: Some(slug),
                    title: Some(title),
                    page_type: Some(page_type),
                    body: Some(body),
                    acl_ref: Some(acl_ref),
                    is_public_world: Some(acl_ref == 0),
                    vector: vec_opt.map(|(f, _)| f.to_vec()),
                    request_id,
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }

            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            let (slot, rec) = engine
                .put_page(PutPageInput {
                    dense_slot,
                    page_id: None,
                    source_id: "default".into(),
                    slug,
                    title,
                    page_type,
                    body: body.clone(),
                    acl_ref,
                    is_public_world: acl_ref == 0,
                    member_owner_id: None,
                    chunks: vec![(0, 0, EMB_READY, body, vec_opt.map(|(_, b)| b))],
                    edge_deltas: Vec::new(),
                    request_id,
                })
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({
                    "dense_slot": slot,
                    "lsn": rec.lsn.get(),
                    "batch_size": rec.batch_size,
                    "idempotent_replay": rec.idempotent_replay,
                }),
            )
        }
        "delete" => {
            let slot: u32 = arg_val(rest, "--slot")
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --slot"))?;
            let request_id = arg_val(rest, "--request-id");
            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-delete".into(),
                    client_id: "cli".into(),
                    op: "delete".into(),
                    dense_slot: Some(slot),
                    request_id,
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            let rec = engine
                .delete_page(slot, request_id)
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({"deleted_slot": slot, "lsn": rec.lsn.get()}),
            )
        }
        "purge" => {
            let slot: u32 = arg_val(rest, "--slot")
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --slot"))?;
            let request_id = arg_val(rest, "--request-id");
            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-purge".into(),
                    client_id: "cli".into(),
                    op: "purge".into(),
                    dense_slot: Some(slot),
                    request_id,
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            let rec = engine
                .purge_page(slot, request_id)
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({"purged_slot": slot, "lsn": rec.lsn.get()}),
            )
        }
        "set-acl" => {
            let acl_ref: u32 = arg_val(rest, "--acl-ref")
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --acl-ref"))?;
            let is_public = has_flag(rest, "--public");
            let principals: Vec<String> = arg_val(rest, "--principals")
                .map(|s| s.split(',').filter(|x| !x.is_empty()).map(|x| x.to_string()).collect())
                .unwrap_or_default();
            let slots: Vec<u32> = arg_val(rest, "--slots")
                .map(|s| s.split(',').filter_map(|x| x.parse::<u32>().ok()).collect())
                .unwrap_or_default();

            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-set-acl".into(),
                    client_id: "cli".into(),
                    op: "set_acl".into(),
                    acl_ref: Some(acl_ref),
                    is_public_world: Some(is_public),
                    allowed_principals: Some(principals),
                    affected_slots: Some(slots),
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            let allowed: BTreeSet<String> = principals.into_iter().collect();
            let rec = engine
                .update_policy(
                    acl_ref,
                    AclPolicyRule {
                        acl_ref,
                        is_public_world: is_public,
                        allowed_principals: allowed,
                    },
                    slots,
                )
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({"acl_ref": acl_ref, "lsn": rec.lsn.get(), "policy_epoch": rec.policy_epoch}),
            )
        }
        "retract-fact" => {
            let claim = arg_val(rest, "--claim").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --claim"))?;
            let subject = arg_val(rest, "--subject");
            let purge = has_flag(rest, "--purge");
            let request_id = arg_val(rest, "--request-id");
            if let Some(sock) = arg_val(rest, "--uds") {
                let mut c = UdsClient::connect(&sock)?;
                let resp = c.call(&UdsRequest {
                    id: "cli-retract-fact".into(),
                    client_id: "cli".into(),
                    op: "retract_fact".into(),
                    claim_text: Some(claim),
                    subject,
                    physical_purge: Some(purge),
                    request_id,
                    ..Default::default()
                })?;
                return write_json_out(arg_val(rest, "--out"), &resp);
            }
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db or --uds"))?);
            let engine = IntegratedEngine::open_or_create(&db, EngineOpenConfig::default())
                .map_err(|e| io::Error::other(e.to_string()))?;
            let rec = engine
                .retract_fact("default", subject, &claim, purge, request_id)
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_json_out(
                arg_val(rest, "--out"),
                &serde_json::json!({"lsn": rec.lsn.get(), "purged": purge}),
            )
        }
        "export-delta" => {
            let db = PathBuf::from(
                arg_val(rest, "--db")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?,
            );
            let since_lsn: u64 = arg_val(rest, "--since-lsn")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let mut open_cfg = EngineOpenConfig::default();
            open_cfg.wal.read_only = true;
            let engine = IntegratedEngine::open_or_create(&db, open_cfg)
                .map_err(|e| io::Error::other(e.to_string()))?;
            let snap = engine.snapshot();
            let delta = engine.v355.export_delta(
                since_lsn,
                snap.durable_lsn.get(),
                snap.checkpoint_lsn.get(),
            );
            let raw = serde_json::to_string_pretty(&delta)
                .map_err(|e| io::Error::other(e.to_string()))?;
            if let Some(p) = arg_val(rest, "--out") {
                if let Some(parent) = Path::new(&p).parent()
                    && !parent.as_os_str().is_empty()
                {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&p, &raw)?;
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "exported_from_disk_cold": delta.exported_from_disk_cold,
                        "extractor_pid": delta.extractor_pid,
                        "since_lsn": delta.since_lsn,
                        "durable_lsn": delta.durable_lsn,
                        "checkpoint_lsn": delta.checkpoint_lsn,
                        "out_path": p,
                        "bytes": raw.len(),
                        "counts": delta.counts,
                        "delta_sha256": delta.delta_sha256,
                    })
                );
            } else {
                println!("{raw}");
            }
            Ok(())
        }
        "verify" => {
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
            let mut open_cfg = EngineOpenConfig::default();
            open_cfg.wal.read_only = true;
            let engine = IntegratedEngine::open_or_create(&db, open_cfg)
                .map_err(|e| io::Error::other(e.to_string()))?;
            let info = engine.verify_integrity()?;
            write_json_out(arg_val(rest, "--out"), &info)
        }
        "downgrade" => {
            if !has_flag(rest, "--to-v1") {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "downgrade requires explicit --to-v1 flag",
                ));
            }
            let db = PathBuf::from(
                arg_val(rest, "--db")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?,
            );
            let out_dir = PathBuf::from(
                arg_val(rest, "--out")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --out <v1-dir>"))?,
            );
            let opts = DowngradeOptions {
                allow_drop_v2_only: has_flag(rest, "--allow-drop-v2-only"),
                verify_after_downgrade: !has_flag(rest, "--no-verify"),
            };
            let rec = downgrade_store_to_v1(&db, &out_dir, &opts)?;
            write_json_out(arg_val(rest, "--receipt-out"), &rec)
        }
        "verify-v1" => {
            let db = PathBuf::from(
                arg_val(rest, "--db")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?,
            );
            let rep = verify_v1_store(&db)?;
            write_json_out(arg_val(rest, "--out"), &rep)
        }
        "sigkill-worker" => {
            let db = PathBuf::from(arg_val(rest, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
            let fp = arg_val(rest, "--failpoint").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --failpoint"))?;
            bench::sr3::run_sigkill_worker(&db, &fp)
        }
        "bench" => {
            if rest.is_empty() {
                usage();
                return Ok(());
            }
            let sub = rest[0].as_str();
            let bargs = &rest[1..];
            let sha = arg_val(bargs, "--engine-sha").unwrap_or_else(self_binary_sha256);
            match sub {
                "sr1" => {
                    let mount = PathBuf::from(arg_val(bargs, "--mount").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --mount"))?);
                    let dev = arg_val(bargs, "--dev").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --dev"))?;
                    let rep = bench::sr1::run_sr1(&mount, &dev, &sha)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "sr2-warm" => {
                    let data = PathBuf::from(arg_val(bargs, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let rep = bench::sr2::run_sr2_warm(&data, &db, &sha)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "sr2-cold" => {
                    let data = PathBuf::from(arg_val(bargs, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let rep = bench::sr2::run_sr2_cold_once(&db, &data)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "sr3" => {
                    let work = PathBuf::from(arg_val(bargs, "--work").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --work"))?);
                    let rep = bench::sr3::run_sr3(&work, &sha)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "sr4" => {
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let data = PathBuf::from(arg_val(bargs, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                    let sock_dir = PathBuf::from(arg_val(bargs, "--sock-dir").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --sock-dir"))?);
                    let secs: u64 = arg_val(bargs, "--secs").and_then(|s| s.parse().ok()).unwrap_or(300);
                    let rep = bench::sr4::run_sr4(&db, &data, &sock_dir, secs, &sha)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "scale782k-build" => {
                    let data = PathBuf::from(arg_val(bargs, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let rep = bench::scale782k::run_scale782k_build(&data, &db)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "scale782k-cold" => {
                    let data = PathBuf::from(arg_val(bargs, "--data").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --data"))?);
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let rep = bench::scale782k::run_scale782k_cold_once(&db, &data)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "scale-gate1-build" => {
                    let corpus = PathBuf::from(arg_val(bargs, "--corpus").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --corpus"))?);
                    let oracle = PathBuf::from(arg_val(bargs, "--oracle").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --oracle"))?);
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let qout = PathBuf::from(arg_val(bargs, "--queries-out").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --queries-out"))?);
                    let pg_exp = arg_val(bargs, "--export-pg").map(PathBuf::from);
                    let pages: usize = arg_val(bargs, "--pages").and_then(|s| s.parse().ok()).unwrap_or(781_780);
                    let rep = bench::scale_gate1::run_scale_gate1_build(
                        &corpus,
                        &oracle,
                        &db,
                        &qout,
                        pg_exp.as_deref(),
                        pages,
                    )?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "scale-gate1-eval" => {
                    let db = PathBuf::from(arg_val(bargs, "--db").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?);
                    let qin = PathBuf::from(arg_val(bargs, "--queries").ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --queries"))?);
                    let cold_only = has_flag(bargs, "--cold-only");
                    let compact_tier2_mbps: Option<u64> = arg_val(bargs, "--compact-tier2-mbps").and_then(|s| s.parse().ok());
                    let fp16_cache_mb: usize = arg_val(bargs, "--fp16-cache-mb").and_then(|s| s.parse().ok()).unwrap_or(128);
                    let ivf_part_cache_mb: usize = arg_val(bargs, "--ivf-part-cache-mb").and_then(|s| s.parse().ok()).unwrap_or(128);
                    let nprobe_override: Option<usize> = arg_val(bargs, "--nprobe").and_then(|s| s.parse().ok());
                    let rerank_k_override: Option<usize> = arg_val(bargs, "--rerank-k").and_then(|s| s.parse().ok());
                    let max_scan_threads_override: Option<usize> = arg_val(bargs, "--max-scan-threads").and_then(|s| s.parse().ok());
                    let rep = bench::scale_gate1::run_scale_gate1_eval(
                        &db,
                        &qin,
                        cold_only,
                        compact_tier2_mbps,
                        fp16_cache_mb,
                        ivf_part_cache_mb,
                        nprobe_override,
                        rerank_k_override,
                        max_scan_threads_override,
                    )?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "gate3-build-corpus" => {
                    let db = PathBuf::from(
                        arg_val(bargs, "--db").ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidInput, "missing --db")
                        })?,
                    );
                    let pages: usize = arg_val(bargs, "--pages")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(10_000);
                    let rep = bench::gate3_rpo_rto::build_gate3_corpus(&db, pages)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)
                }
                "gate3-verify-rpo" => {
                    let db = PathBuf::from(
                        arg_val(bargs, "--db").ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidInput, "missing --db")
                        })?,
                    );
                    let mf_path = PathBuf::from(
                        arg_val(bargs, "--manifest").ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidInput, "missing --manifest")
                        })?,
                    );
                    let mf_raw = std::fs::read_to_string(&mf_path)?;
                    let mf: bench::gate3_rpo_rto::Gate3CorpusManifest =
                        serde_json::from_str(&mf_raw)
                            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                    let rep = bench::gate3_rpo_rto::verify_gate3_rpo(&db, &mf)?;
                    write_json_out(arg_val(bargs, "--out"), &rep)?;
                    if !rep.rpo_zero_pass {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("RPO verification failed: {:?}", rep.failures),
                        ));
                    }
                    Ok(())
                }
                other => Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("unknown bench subcommand: {other}"),
                )),
            }
        }
        "backup" => {
            let db = PathBuf::from(
                arg_val(rest, "--db")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --db"))?,
            );
            let backup_dir = PathBuf::from(
                arg_val(rest, "--backup")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --backup"))?,
            );
            let key = resolve_backup_key(rest)?;
            let opts = BackupOptions {
                authoritative_only: has_flag(rest, "--authoritative-only"),
                chunk_size: arg_val(rest, "--chunk-size").and_then(|s| s.parse().ok()),
            };
            let receipt = backup_store_encrypted(&db, &backup_dir, &key, &opts)?;
            write_json_out(arg_val(rest, "--out"), &receipt)
        }
        "restore" => {
            let backup_dir = PathBuf::from(
                arg_val(rest, "--backup")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --backup"))?,
            );
            let target_dir = PathBuf::from(
                arg_val(rest, "--target")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --target"))?,
            );
            let key = resolve_backup_key(rest)?;
            let opts = RestoreOptions {
                rebuild_indexes: has_flag(rest, "--rebuild-indexes"),
                verify_after_restore: !has_flag(rest, "--no-verify"),
            };
            let receipt = restore_store_encrypted(&backup_dir, &target_dir, &key, &opts)?;
            write_json_out(arg_val(rest, "--out"), &receipt)
        }
        "inspect-backup" => {
            let backup_dir = PathBuf::from(
                arg_val(rest, "--backup")
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing --backup"))?,
            );
            let key = resolve_backup_key(rest)?;
            let manifest = inspect_backup_manifest(&backup_dir, &key)?;
            write_json_out(arg_val(rest, "--out"), &manifest)
        }
        other => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unknown command: {other}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};

    #[test]
    fn integrated_e2e_put_query_acl_uds_and_purge() {
        let dir = std::env::temp_dir().join(format!("gbrain_stage1_e2e_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

        let (v0, b0) = make_unit_fp16_vector(11);
        let (slot0, rec0) = engine
            .put_page(PutPageInput {
                dense_slot: Some(0),
                page_id: Some(1),
                source_id: "default".into(),
                slug: "e2e/hello".into(),
                title: "Hello Integrated".into(),
                page_type: "type-000".into(),
                body: "integrated stage1 rust engine unicorn".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(1, 0, EMB_READY, "integrated stage1 rust engine unicorn".into(), Some(b0))],
                edge_deltas: vec![PackedEdgeDelta {
                    src_slot: 0,
                    dst_slot: 1,
                    kind: LinkKind::Supersedes,
                    op: EdgeDeltaOp::Add,
                }],
                request_id: Some("req-e2e-1".into()),
            })
            .unwrap();
        assert_eq!(slot0, 0);
        assert_eq!(rec0.lsn.get(), 2); // PutPage + UpsertVectorChunk

        // Verify hybrid query hits slot 0 over UDS!
        let sock = dir.join("test.sock");
        let server = FairUdsServer::start(engine.clone(), UdsServerConfig::default_at(&sock)).unwrap();
        let mut client = UdsClient::connect(&sock).unwrap();
        let resp = client
            .call(&UdsRequest {
                id: "q1".into(),
                client_id: "t1".into(),
                op: "query".into(),
                text: Some("unicorn".into()),
                vector: Some(v0.to_vec()),
                mode: Some(QueryMode::Hybrid),
                top_k: Some(5),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(resp.status, 200);
        let hits = resp.data.unwrap()["hits"].as_array().unwrap().clone();
        assert_eq!(hits[0]["dense_slot"].as_u64(), Some(0));

        // Verify LinkKind::Supersedes = 4 backlink over UDS!
        let bl = client
            .call(&UdsRequest {
                id: "b1".into(),
                client_id: "t1".into(),
                op: "backlinks".into(),
                dense_slot: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(bl.status, 200);
        assert_eq!(bl.data.unwrap()["count"].as_u64(), Some(1));

        // Verify physical HardPurge removes slot 0!
        let pr = client
            .call(&UdsRequest {
                id: "p1".into(),
                client_id: "t1".into(),
                op: "purge".into(),
                dense_slot: Some(0),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(pr.status, 200);
        server.stop();

        let after = engine
            .query(&QueryRequest {
                text: Some("unicorn".into()),
                vector: Some(v0),
                mode: QueryMode::Hybrid,
                top_k: 5,
                ..Default::default()
            })
            .unwrap();
        assert!(after.hits.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
