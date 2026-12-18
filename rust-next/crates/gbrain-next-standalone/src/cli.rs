//! Standalone `gbrain-next` CLI command router wired end-to-end onto `gbrain_next::Brain`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use gbrain_next::{
    Brain, CompactionMode, Error, OpenOptions, PutPageRequest, all_error_codes, lookup_error_code,
};
use gbrain_next_domain::{
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, PageSlug, RequestId, SafeText, SourceNamespace,
};
use gbrain_next_index::IngestOptions;
use gbrain_next_storage::{DurabilityMode, OpenMode};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::bench::run_ledger;
use crate::mcp::{dispatch_scoped, run_serve_with_options};
use crate::migrate::migrate_from_pglite;
use crate::setup::{SetupOptions, run_setup};

const BOOLS: &str = "--json --readonly --stdin --private --purge --confirm-purge --include-deleted --takeover --confirm-takeover --skip-smoke --dry-run --selftest --full --storage --help -h";
const KV_FLAGS: &str = "--brain --durability --source --type --kind --match --old --new --to-source --reason --content-origin --provenance --request-id --limit --section --since --title --body --file --alias --entity --dir --name --config-dir --from-pglite --tier --compaction-mode --compact-deadline-ms";
const STR_MAP: &str = "--source:source --type:page_type --kind:kind --match:match --old:old_text --to-source:to_source --reason:reason --content-origin:content_origin --provenance:provenance --request-id:request_id";

fn subcommand_help(cmd: &str) -> Option<&'static str> {
    Some(match cmd {
        "init" => {
            "USAGE: gbrain-next init [--brain <DIR>] [--durability full|barrier] [--json]\nEXAMPLE: gbrain-next init --brain ~/.gbrain-next --json\n"
        }
        "import" => {
            "USAGE: gbrain-next import <DIR> [--brain <DIR>] [--source <NS>] [--compaction-mode defer|inline|background|manual] [--json]\nEXAMPLE: gbrain-next import ./notes --brain ~/.gbrain-next --source notes --json\n"
        }
        "put" => {
            "USAGE: gbrain-next put <SLUG> (--body <TEXT> | --file <PATH> | --stdin) [--title <T>] [--type <T>] [--source <NS>] [--private] [--json]\nEXAMPLE: gbrain-next put hello --title Hello --body 'World' --brain ~/.gbrain-next --json\n"
        }
        "edit" => {
            "USAGE: gbrain-next edit <SLUG> [--old <TEXT>] (--new <TEXT> | --stdin) [--source <NS>] [--json]\nEXAMPLE: gbrain-next edit hello --old World --new Rust --brain ~/.gbrain-next --json\n"
        }
        "get" => {
            "USAGE: gbrain-next get <SLUG[#line=N-M]> [--source <NS>] [--section <N>] [--json]\nEXAMPLE: gbrain-next get hello --brain ~/.gbrain-next --json\n"
        }
        "delete" => {
            "USAGE: gbrain-next delete <SLUG> [--source <NS>] [--purge --confirm-purge] [--json]\nEXAMPLE: gbrain-next delete hello --brain ~/.gbrain-next --json\n"
        }
        "search" => {
            "USAGE: gbrain-next search <QUERY> [--source <NS>] [--type <T>] [--match keyword|hybrid] [--limit <N>] [--json]\nEXAMPLE: gbrain-next search 'rust index' --brain ~/.gbrain-next --json\n"
        }
        "query" => {
            "USAGE: gbrain-next query <QUERY> [--source <NS>] [--type <T>] [--match keyword|hybrid] [--limit <N>] [--json]\nEXAMPLE: gbrain-next query 'rust index' --brain ~/.gbrain-next --json\n"
        }
        "list" => {
            "USAGE: gbrain-next list [--source <NS>] [--type <T>] [--include-deleted] [--limit <N>] [--json]\nEXAMPLE: gbrain-next list --brain ~/.gbrain-next --json\n"
        }
        "find" => {
            "USAGE: gbrain-next find <PATTERN> [--source <NS>] [--type <T>] [--limit <N>] [--json]\nEXAMPLE: gbrain-next find 'hello*' --brain ~/.gbrain-next --json\n"
        }
        "links" => {
            "USAGE: gbrain-next links <SLUG> [--source <NS>] [--json]\nEXAMPLE: gbrain-next links hello --brain ~/.gbrain-next --json\n"
        }
        "backlinks" => {
            "USAGE: gbrain-next backlinks <SLUG> [--source <NS>] [--json]\nEXAMPLE: gbrain-next backlinks hello --brain ~/.gbrain-next --json\n"
        }
        "add-link" => {
            "USAGE: gbrain-next add-link <FROM_SLUG> <TO_SLUG> [--kind <K>] [--source <NS>] [--to-source <NS>] [--json]\nEXAMPLE: gbrain-next add-link a b --kind mentions --brain ~/.gbrain-next --json\n"
        }
        "remove-link" => {
            "USAGE: gbrain-next remove-link <FROM_SLUG> <TO_SLUG> [--kind <K>] [--source <NS>] [--to-source <NS>] [--json]\nEXAMPLE: gbrain-next remove-link a b --kind mentions --brain ~/.gbrain-next --json\n"
        }
        "timeline" => {
            "USAGE: gbrain-next timeline [--source <NS>] [--since <EPOCH_US>] [--limit <N>] [--json]\nEXAMPLE: gbrain-next timeline --brain ~/.gbrain-next --json\n"
        }
        "alias" => {
            "USAGE: gbrain-next alias add <SLUG> <ALIAS> [--source <NS>] [--json]\nEXAMPLE: gbrain-next alias add alice 'Alice Example' --brain ~/.gbrain-next --json\n"
        }
        "resolve-alias" => {
            "USAGE: gbrain-next resolve-alias <ALIAS> [--source <NS>] [--json]\nEXAMPLE: gbrain-next resolve-alias 'Alice Example' --brain ~/.gbrain-next --json\n"
        }
        "remember" => {
            "USAGE: gbrain-next remember --entity <SLUG> <FACT> [--kind fact|event|preference|commitment|belief] [--provenance <P>] [--json]\nEXAMPLE: gbrain-next remember --entity alice 'Prefers Rust' --brain ~/.gbrain-next --json\n"
        }
        "forget" => {
            "USAGE: gbrain-next forget --entity <SLUG> <CLAIM> [--reason <R>] [--json]\nEXAMPLE: gbrain-next forget --entity alice 'Prefers Rust' --reason privacy --brain ~/.gbrain-next --json\n"
        }
        "index" => {
            "USAGE: gbrain-next index compact [--full] [--storage] [--brain <DIR>] [--json] | gbrain-next index status [--brain <DIR>] [--json]\nEXAMPLE: gbrain-next index compact --brain ~/.gbrain-next --json\n"
        }
        "write-request" => {
            "USAGE: gbrain-next write-request <REQUEST_ID> [--brain <DIR>] [--json]\nEXAMPLE: gbrain-next write-request req-1 --brain ~/.gbrain-next --json\n"
        }
        "export" => {
            "USAGE: gbrain-next export --dir <EMPTY_DIR> [--source <NS>] [--brain <DIR>] [--json]\nEXAMPLE: gbrain-next export --dir ./backup-md --brain ~/.gbrain-next --json\n"
        }
        "doctor" => {
            "USAGE: gbrain-next doctor [--brain <DIR>] [--selftest] [--json]\nEXAMPLE: gbrain-next doctor --brain ~/.gbrain-next --json\n"
        }
        "errors" => {
            "USAGE: gbrain-next errors [CODE] [--json]\nEXAMPLE: gbrain-next errors fact_withdrawn --json\n"
        }
        "setup" => {
            "USAGE: gbrain-next setup claude-code|codex [--brain <DIR>] [--name <NAME>] [--takeover --confirm-takeover] [--json]\nEXAMPLE: gbrain-next setup claude-code --brain ~/.gbrain-next --json\n"
        }
        "migrate" => {
            "USAGE: gbrain-next migrate --from-pglite <EXPORT_DIR> [--brain <DIR>] [--dry-run] [--json]\nEXAMPLE: gbrain-next migrate --from-pglite ./export --brain ~/.gbrain-next --json\n"
        }
        "serve" => {
            "USAGE: gbrain-next serve [--brain <DIR>] [--durability full|barrier] [--compaction-mode background|inline|defer|manual]\nEXAMPLE: gbrain-next serve --brain ~/.gbrain-next\n"
        }
        "bench" => {
            "USAGE: gbrain-next bench ledger --tier 1k|10k|200k [--json]\nEXAMPLE: gbrain-next bench ledger --tier 1k --json\n"
        }
        _ => return None,
    })
}

struct Cli {
    pos: Vec<String>,
    kv: BTreeMap<String, Vec<String>>,
    flags: BTreeSet<String>,
}

impl Cli {
    fn parse(args: &[String]) -> Result<Self, Error> {
        let (mut pos, mut kv, mut flags, mut i, mut end) = (
            Vec::new(),
            BTreeMap::<String, Vec<String>>::new(),
            BTreeSet::new(),
            0,
            false,
        );
        while i < args.len() {
            let t = args[i].as_str();
            if !end && t == "--" {
                (end, i) = (true, i + 1);
            } else if !end && BOOLS.split_whitespace().any(|f| f == t) {
                flags.insert(t.into());
                i += 1;
            } else if !end && KV_FLAGS.split_whitespace().any(|f| f == t) {
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| Error::invalid_argument(t, "missing value"))?;
                kv.entry(t.into()).or_default().push(v.clone());
                i += 2;
            } else if !end
                && let Some((k, v)) = t.split_once('=')
                && t.starts_with('-')
            {
                if KV_FLAGS.split_whitespace().any(|f| f == k) {
                    kv.entry(k.into()).or_default().push(v.to_owned());
                    i += 1;
                } else if BOOLS.split_whitespace().any(|f| f == k) {
                    return Err(Error::invalid_argument(
                        k,
                        "boolean flag does not take a value",
                    ));
                } else {
                    // Strip =value so secrets like --key=<secret> NEVER echo in errors!
                    return Err(Error::invalid_argument(
                        "flag",
                        format!("unknown flag '{k}'"),
                    ));
                }
            } else if !end && t.starts_with('-') {
                let safe_name = t.split_once('=').map_or(t, |(k, _)| k);
                return Err(Error::invalid_argument(
                    "flag",
                    format!("unknown flag '{safe_name}'"),
                ));
            } else {
                pos.push(t.into());
                i += 1;
            }
        }
        Ok(Self { pos, kv, flags })
    }
    fn get(&self, k: &str) -> Option<&str> {
        self.kv.get(k).and_then(|v| v.last()).map(String::as_str)
    }
    fn req(&self, k: &str) -> Result<&str, Error> {
        self.get(k)
            .ok_or_else(|| Error::invalid_argument(k, format!("missing {k}")))
    }
    fn has(&self, k: &str) -> bool {
        self.flags.contains(k)
    }
    fn arg(&self, i: usize, n: &str) -> Result<&str, Error> {
        self.pos
            .get(i + 1)
            .map(String::as_str)
            .ok_or_else(|| Error::invalid_argument(n, format!("missing {n}")))
    }
    fn brain_dir(&self) -> PathBuf {
        if let Some(p) = self.get("--brain") {
            return PathBuf::from(p);
        }
        if let Ok(p) = std::env::var("GBRAIN_NEXT_DIR")
            && !p.trim().is_empty()
        {
            return PathBuf::from(p);
        }
        std::env::var("HOME")
            .map_or_else(|_| PathBuf::from("."), PathBuf::from)
            .join(".gbrain-next")
    }
    fn durability(&self) -> Result<DurabilityMode, Error> {
        match self.get("--durability").unwrap_or("full-sync") {
            "full" | "full-sync" | "full_sync" => Ok(DurabilityMode::FullSync),
            "barrier" => Ok(DurabilityMode::Barrier),
            o => Err(Error::invalid_argument(
                "--durability",
                format!("expected full|full-sync|barrier, got '{o}'"),
            )),
        }
    }
    fn compaction_mode(&self, default: CompactionMode) -> Result<CompactionMode, Error> {
        let raw = self
            .get("--compaction-mode")
            .map(str::to_owned)
            .or_else(|| {
                std::env::var("GBRAIN_NEXT_COMPACTION_MODE")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            });
        match raw.as_deref().map(str::trim) {
            None => Ok(default),
            Some("defer") => Ok(CompactionMode::Defer),
            Some("inline" | "opportunistic_inline" | "opportunistic-inline") => {
                Ok(CompactionMode::OpportunisticInline)
            }
            Some("background") => Ok(CompactionMode::Background),
            Some("manual") => Ok(CompactionMode::Manual),
            Some(other) => Err(Error::invalid_argument(
                "--compaction-mode",
                format!("expected defer|inline|background|manual, got '{other}'"),
            )),
        }
    }
    fn compact_deadline_ms(&self) -> Result<Option<u64>, Error> {
        let raw = self
            .get("--compact-deadline-ms")
            .map(str::to_owned)
            .or_else(|| {
                std::env::var("GBRAIN_NEXT_INLINE_COMPACT_DEADLINE_MS")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            });
        raw.as_deref()
            .map(|s| {
                s.trim().parse::<u64>().map_err(|_| {
                    Error::invalid_argument(
                        "--compact-deadline-ms",
                        "expected non-negative integer",
                    )
                })
            })
            .transpose()
    }
    fn open_opts(&self, create: bool) -> Result<OpenOptions, Error> {
        let dur = self.durability()?;
        let mode = self.compaction_mode(CompactionMode::OpportunisticInline)?;
        let deadline = self.compact_deadline_ms()?;
        if dur == DurabilityMode::Barrier {
            eprintln!(
                "[gbrain notice] durability=barrier (durable=false); commits are not power-loss durable"
            );
        }
        let ro = self.has("--readonly");
        let mut o = OpenOptions::default()
            .with_durability(dur)
            .with_compaction_mode(mode)
            .with_stderr_progress(true);
        if let Some(ms) = deadline {
            o = o.with_inline_compact_deadline_ms(Some(ms));
        }
        o.mode = if ro {
            OpenMode::ReadOnly
        } else {
            OpenMode::ReadWrite
        };
        o.create_if_missing = create && !ro;
        Ok(o)
    }
    fn params(&self, extra: &[(&str, Value)]) -> Result<Value, Error> {
        let mut m = Map::new();
        for pair in STR_MAP.split_whitespace() {
            if let Some((fl, key)) = pair.split_once(':')
                && let Some(v) = self.get(fl)
            {
                m.insert(key.into(), Value::String(v.into()));
            }
        }
        for &(fl, key) in &[("--limit", "limit"), ("--section", "section_id")] {
            if let Some(v) = self.get(fl) {
                let n = v
                    .parse::<u64>()
                    .map_err(|_| Error::invalid_argument(fl, "invalid integer"))?;
                m.insert(key.into(), json!(n));
            }
        }
        if let Some(v) = self.get("--since") {
            let n = v
                .parse::<i64>()
                .map_err(|_| Error::invalid_argument("--since", "invalid integer"))?;
            m.insert("since".into(), json!(n));
        }
        for (k, v) in extra {
            if !v.is_null() {
                m.insert((*k).into(), v.clone());
            }
        }
        Ok(Value::Object(m))
    }
}

fn has_json_flag(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let t = args[i].as_str();
        if t == "--" {
            break;
        }
        if t == "--json" {
            return true;
        }
        if !t.contains('=') && KV_FLAGS.split_whitespace().any(|f| f == t) {
            i += 2;
        } else {
            i += 1;
        }
    }
    false
}

/// Dispatches M2a-3 CLI subcommands. Returns `None` when `main.rs` handles M0 commands.
pub fn try_dispatch(args: &[String]) -> Option<ExitCode> {
    let first = args.first().map(String::as_str)?;
    if matches!(
        first,
        "-h" | "--help" | "-V" | "--version" | "abi-info" | "serve-stdio" | "execute"
    ) {
        return None;
    }
    let raw_jf = has_json_flag(args);
    let cli = match Cli::parse(args) {
        Ok(c) => c,
        Err(e) => return Some(emit_error(&e, raw_jf)),
    };
    let jf = cli.has("--json");
    let cmd = cli.pos.first().map(String::as_str)?;
    if cli.has("--help") || cli.has("-h") {
        if let Some(help) = subcommand_help(cmd) {
            print!("{help}");
            return Some(ExitCode::SUCCESS);
        }
        return Some(emit_error(
            &Error::invalid_argument("command", format!("unknown command '{cmd}'")),
            jf,
        ));
    }
    for (flag, allowed_cmds, msg) in [
        (
            "--private",
            &["put"][..],
            "use 'put --private' to set page privacy",
        ),
        (
            "--dry-run",
            &["migrate"][..],
            "--dry-run is only supported on 'migrate'",
        ),
        (
            "--purge",
            &["delete"][..],
            "--purge is only supported on 'delete'",
        ),
        (
            "--confirm-purge",
            &["delete"][..],
            "--confirm-purge is only supported on 'delete'",
        ),
        (
            "--include-deleted",
            &["list"][..],
            "--include-deleted is only supported on 'list'",
        ),
        (
            "--takeover",
            &["setup"][..],
            "--takeover is only supported on 'setup'",
        ),
        (
            "--confirm-takeover",
            &["setup"][..],
            "--confirm-takeover is only supported on 'setup'",
        ),
        (
            "--skip-smoke",
            &["setup"][..],
            "--skip-smoke is only supported on 'setup'",
        ),
        (
            "--stdin",
            &["put", "edit"][..],
            "--stdin is only supported on 'put' and 'edit'",
        ),
        (
            "--selftest",
            &["doctor"][..],
            "--selftest is only supported on 'doctor'",
        ),
        (
            "--full",
            &["index"][..],
            "--full is only supported on 'index compact'",
        ),
        (
            "--storage",
            &["index"][..],
            "--storage is only supported on 'index compact'",
        ),
    ] {
        if cli.has(flag) && !allowed_cmds.contains(&cmd) {
            return Some(emit_error(&Error::invalid_argument(flag, msg), jf));
        }
    }
    if cmd == "serve" {
        if cli.has("--readonly") {
            return Some(emit_error(
                &Error::invalid_argument("--readonly", "serve requires ReadWrite access"),
                jf,
            ));
        }
        let dur = match cli.durability() {
            Ok(d) => d,
            Err(e) => return Some(emit_error(&e, jf)),
        };
        let mode = match cli.compaction_mode(CompactionMode::Background) {
            Ok(m) => m,
            Err(e) => return Some(emit_error(&e, jf)),
        };
        let deadline = match cli.compact_deadline_ms() {
            Ok(ms) => ms,
            Err(e) => return Some(emit_error(&e, jf)),
        };
        if cli.pos.len() > 1 {
            return Some(emit_error(
                &Error::invalid_argument("serve", format!("unexpected '{}'", cli.pos[1])),
                jf,
            ));
        }
        if dur == DurabilityMode::Barrier {
            eprintln!("[gbrain notice] durability=barrier (durable=false)");
        }
        let (si, so) = (io::stdin(), io::stdout());
        return Some(
            run_serve_with_options(&cli.brain_dir(), dur, mode, deadline, si.lock(), so.lock())
                .map_or_else(|e| emit_error(&e, jf), |()| ExitCode::SUCCESS),
        );
    }
    if cli.get("--durability").is_some()
        && let Err(e) = cli.durability()
    {
        return Some(emit_error(&e, jf));
    }
    if cli.get("--compaction-mode").is_some()
        && let Err(e) = cli.compaction_mode(CompactionMode::OpportunisticInline)
    {
        return Some(emit_error(&e, jf));
    }
    if cli.get("--compact-deadline-ms").is_some()
        && let Err(e) = cli.compact_deadline_ms()
    {
        return Some(emit_error(&e, jf));
    }
    match exec(&cli, cmd) {
        Some(Ok(v)) => {
            if let Some(reason) = v.get("degraded").and_then(Value::as_str) {
                eprintln!("[gbrain degraded: {reason}]");
            } else if v.get("degraded").and_then(Value::as_bool) == Some(true) {
                if let Some(reason) = v.get("degraded_reason").and_then(Value::as_str) {
                    eprintln!("[gbrain degraded: {reason}]");
                } else {
                    eprintln!(
                        "[gbrain degraded: migration completed with fallback or unresolved metadata]"
                    );
                }
            }
            let s = if jf {
                serde_json::to_string(&v)
            } else {
                serde_json::to_string_pretty(&v)
            };
            println!("{}", s.unwrap_or_default());
            if v.get("ok")
                .or_else(|| v.get("all_gates_passed"))
                .and_then(Value::as_bool)
                == Some(false)
            {
                Some(ExitCode::from(1))
            } else {
                Some(ExitCode::SUCCESS)
            }
        }
        Some(Err(e)) => Some(emit_error(&e, jf)),
        None => {
            if cmd == "doctor" && cli.has("--selftest") {
                None
            } else if jf {
                Some(emit_error(
                    &Error::invalid_argument("command", format!("unknown command '{cmd}'")),
                    true,
                ))
            } else {
                None
            }
        }
    }
}

/// Formats and prints an `AGENT_OPERATOR_v1` error and returns its coarse exit code.
pub fn emit_error(err: &Error, json_mode: bool) -> ExitCode {
    let env = err.to_envelope(false);
    if json_mode {
        println!("{}", serde_json::to_string(&env).unwrap_or_default());
    } else {
        eprintln!("error[{}]: {}", env.code, env.message);
        if let Some(c) = &env.fix.command {
            eprintln!("  fix: {c}");
        }
        if let Some(u) = &env.fix.user_message {
            eprintln!("  confirm: {u}");
        }
    }
    ExitCode::from(env.exit_code)
}

fn to_v<T: Serialize>(v: T) -> Result<Value, Error> {
    serde_json::to_value(v).map_err(|e| Error::io("json", e.to_string()))
}
fn stdin_s() -> Result<String, Error> {
    let mut s = String::new();
    io::stdin().read_to_string(&mut s)?;
    Ok(s)
}

fn exec(a: &Cli, cmd: &str) -> Option<Result<Value, Error>> {
    let dir = a.brain_dir();
    let ro_storage = || Brain::open(&dir, OpenOptions::read_only().with_degraded_index(true));
    let ro_search = || Brain::open(&dir, OpenOptions::read_only());
    let rw = |c| Brain::open(&dir, a.open_opts(c)?);
    let rd = |op, ex: &[(&str, Value)]| dispatch_scoped(&ro_storage()?.local(), op, &a.params(ex)?);
    let wr = |c, op, ex: &[(&str, Value)]| dispatch_scoped(&rw(c)?.local(), op, &a.params(ex)?);
    let tail = || a.pos[1..].join(" ");
    Some(match cmd {
        "init" => rw(true).and_then(|b| {
            let doc = b.doctor()?;
            Ok(json!({ "ok": doc.ok, "brain_dir": dir.display().to_string(), "durable": doc.durable, "durability_mode": doc.durability_mode, "schema_fingerprint_fnv1a": EXPECTED_SCHEMA_FINGERPRINT_FNV1A, "search_mode": "bm25_lexical_keyless" }))
        }),
        "doctor" if a.has("--selftest") => return None,
        "doctor" => (|| {
            let b = ro_storage()?;
            let doc = b.doctor()?;
            let mut v = to_v(&doc)?;
            if let Some(o) = v.as_object_mut() {
                if doc.degraded {
                    o.insert("degraded_reason".into(), json!("background_compaction_or_store_degraded"));
                }
                if !doc.poisoned {
                    let ig = b.verify_integrity()?;
                    o.insert(
                        "integrity".into(),
                        json!({ "epoch": ig.epoch, "page_count": ig.page_count, "chunk_count": ig.chunk_count, "policy_count": ig.policy_count }),
                    );
                }
            }
            Ok(v)
        })(),
        "import" => (|| {
            let src_dir_str = a.arg(0, "dir")?;
            let id = a.get("--request-id").map_or_else(|| format!("imp-{}", gbrain_next_storage::now_utc_us()), str::to_owned);
            let opts = IngestOptions::new(SourceNamespace::new(a.get("--source").unwrap_or("notes"))?, SafeText::new(id)?);
            let r = rw(true)?.import_dir(Path::new(src_dir_str), &opts)?;
            if r.expected_docs >= 100 {
                eprintln!(
                    "[gbrain progress] imported {}/{} docs ({} chunks, {} failed)",
                    r.extracted_docs, r.expected_docs, r.total_chunks, r.failed_docs
                );
            }
            if r.failed_docs > 0 {
                let retry_cmd = format!(
                    "gbrain-next import '{}' --brain '{}' --source '{}'",
                    src_dir_str,
                    dir.display(),
                    r.source_id.as_str()
                );
                Ok(json!({
                    "ok": false,
                    "degraded": true,
                    "degraded_reason": "partial_import",
                    "source_id": r.source_id.as_str(),
                    "expected_docs": r.expected_docs,
                    "extracted_docs": r.extracted_docs,
                    "failed_docs": r.failed_docs,
                    "failed_files": r.failed_files,
                    "retry_command": retry_cmd,
                    "total_chunks": r.total_chunks
                }))
            } else {
                Ok(json!({
                    "source_id": r.source_id.as_str(),
                    "expected_docs": r.expected_docs,
                    "extracted_docs": r.extracted_docs,
                    "failed_docs": r.failed_docs,
                    "failed_files": r.failed_files,
                    "total_chunks": r.total_chunks
                }))
            }
        })(),
        "put" => (|| {
            let sl = a.arg(0, "slug")?;
            let body = if let Some(b) = a.get("--body") { b.into() } else if let Some(p) = a.get("--file") { fs::read_to_string(p)? } else if a.has("--stdin") { stdin_s()? } else { return Err(Error::invalid_argument("body", "pass --body, --file, or --stdin")); };
            let src = SourceNamespace::new(a.get("--source").unwrap_or("notes"))?;
            let mut req = PutPageRequest::new(src.clone(), PageSlug::new(sl)?, a.get("--title").unwrap_or(sl), body);
            a.get("--type").unwrap_or("note").clone_into(&mut req.page_type);
            req.aliases = a.kv.get("--alias").cloned().unwrap_or_default();
            req.request_id = a.get("--request-id").map(RequestId::new).transpose()?;
            req.mark_private = a.has("--private");
            to_v(rw(true)?.local().put_page(req)?)
        })(),
        "edit" => (|| {
            let nt = if let Some(n) = a.get("--new") { n.into() } else if a.has("--stdin") { stdin_s()? } else { return Err(Error::invalid_argument("new", "pass --new or --stdin")); };
            wr(false, "edit_page", &[("slug", json!(a.arg(0, "slug")?)), ("new_text", json!(nt))])
        })(),
        "get" => a.arg(0, "slug").and_then(|s| rd("get_page", &[("slug", json!(s))])),
        "delete" => a.arg(0, "slug").and_then(|s| wr(false, "delete_page", &[("slug", json!(s)), ("purge", json!(a.has("--purge"))), ("confirm_purge", json!(a.has("--confirm-purge")))])),
        "search" | "query" => (|| {
            if a.get("--match") == Some("hybrid") { eprintln!("[gbrain notice] keyless mode active: serving BM25 lexical search"); }
            dispatch_scoped(&ro_search()?.local(), cmd, &a.params(&[("query", json!(tail()))])?)
        })(),
        "list" => rd("list_pages", &[("include_deleted", json!(a.has("--include-deleted")))]),
        "find" => a.arg(0, "pattern").and_then(|p| rd("find_pages", &[("pattern", json!(p))])),
        "links" | "backlinks" => a.arg(0, "slug").and_then(|s| rd(if cmd == "links" { "get_links" } else { "get_backlinks" }, &[("slug", json!(s))])),
        "add-link" | "remove-link" => (|| wr(false, if cmd == "add-link" { "add_link" } else { "remove_link" }, &[("from_slug", json!(a.arg(0, "from_slug")?)), ("to_slug", json!(a.arg(1, "to_slug")?)), ("kind", json!(a.get("--kind").unwrap_or("mentions")))]))(),
        "timeline" => rd("get_timeline", &[]),
        "alias" => (|| {
            if a.arg(0, "subcommand")? != "add" { return Err(Error::invalid_argument("alias", "supported: alias add <slug> <alias>")); }
            let (src, rid) = (SourceNamespace::new(a.get("--source").unwrap_or("notes"))?, a.get("--request-id").map(RequestId::new).transpose()?);
            to_v(rw(false)?.local().add_alias(&src, &PageSlug::new(a.arg(1, "slug")?)?, a.arg(2, "alias")?, rid)?)
        })(),
        "resolve-alias" => rd("resolve_alias", &[("alias", json!(tail()))]),
        "remember" => a.req("--entity").and_then(|e| wr(true, "remember", &[("entity_slug", json!(e)), ("fact", json!(tail())), ("provenance", json!(a.get("--provenance").unwrap_or("cli")))])),
        "forget" => a.req("--entity").and_then(|e| wr(false, "forget", &[("entity_slug", json!(e)), ("claim", json!(tail()))])),
        "index" => a.arg(0, "subcommand").and_then(|s| match s {
            "compact" => {
                if a.has("--readonly") {
                    return Err(Error::invalid_argument(
                        "--readonly",
                        "index compact requires ReadWrite access",
                    ));
                }
                let compact_storage = a.has("--storage");
                if a.has("--full") {
                    let mut opts = a.open_opts(false)?;
                    opts.compaction_mode = Some(CompactionMode::Manual);
                    let brain = Brain::open_for_repair(&dir, opts)?;
                    if brain.index_stats().rebuilds_completed > 0 && brain.is_base_up_to_date() {
                        let st_compacted = if compact_storage {
                            brain.compact_storage_only()?
                        } else {
                            false
                        };
                        let st = brain.index_stats();
                        return Ok(json!({
                            "repaired_on_open": true,
                            "cutoff_epoch": st.base_epoch,
                            "latest_epoch": st.epoch,
                            "pruned_index_log_entries": 0,
                            "preserved_micro_epochs": [],
                            "storage_compacted": st_compacted,
                        }));
                    }
                    to_v(brain.compact_with_storage(compact_storage)?)
                } else {
                    let mut opts = a.open_opts(false)?;
                    opts.compaction_mode = Some(CompactionMode::Manual);
                    to_v(Brain::open(&dir, opts)?.compact_with_storage(compact_storage)?)
                }
            }
            "status" => {
                if a.has("--full") {
                    return Err(Error::invalid_argument(
                        "--full",
                        "--full is only supported on 'index compact'",
                    ));
                }
                if a.has("--storage") {
                    return Err(Error::invalid_argument(
                        "--storage",
                        "--storage is only supported on 'index compact'",
                    ));
                }
                let b = ro_storage()?;
                match b.index_status() {
                    Some(st) => to_v(st),
                    None => Err(Error::not_found(Some("index status unavailable".into()))),
                }
            }
            _ => Err(Error::invalid_argument(
                "index",
                "supported: index compact [--full] [--storage] | index status",
            )),
        }),
        "write-request" => a.arg(0, "request_id").and_then(|id| rd("get_write_request", &[("request_id", json!(id))])),
        "export" => (|| to_v(ro_storage()?.export_dir(Path::new(a.req("--dir")?), a.get("--source").map(SourceNamespace::new).transpose()?.as_ref())?))(),
        "errors" => match a.pos.get(1).map(String::as_str) {
            Some(c) => lookup_error_code(c).ok_or_else(|| Error::not_found(Some(format!("unknown error '{c}'")))).and_then(to_v),
            None => to_v(all_error_codes()),
        },
        "setup" => a.arg(0, "harness").and_then(|h| {
            if a.has("--readonly") {
                return Err(Error::invalid_argument(
                    "--readonly",
                    "setup writes configuration and initializes the brain",
                ));
            }
            let durability = a.durability()?;
            if durability == DurabilityMode::Barrier {
                eprintln!("[gbrain notice] durability=barrier (durable=false); commits are not power-loss durable");
            }
            run_setup(&SetupOptions {
                harness: h.into(), brain_dir: dir.clone(), server_name: a.get("--name").unwrap_or("gbrain-next").into(),
                takeover: a.has("--takeover"), confirm_takeover: a.has("--confirm-takeover"),
                config_dir: a.get("--config-dir").map(PathBuf::from), skip_smoke: a.has("--skip-smoke"),
                durability,
            })
        }),
        "migrate" => a.req("--from-pglite").and_then(|s| {
            if a.has("--readonly") && !a.has("--dry-run") {
                return Err(Error::invalid_argument(
                    "--readonly",
                    "migrate writes into target brain (use --dry-run for read-only preflight)",
                ));
            }
            let durability = a.durability()?;
            if durability == DurabilityMode::Barrier {
                eprintln!("[gbrain notice] durability=barrier (durable=false); commits are not power-loss durable");
            }
            migrate_from_pglite(Path::new(s), &dir, a.has("--dry-run"), durability)
        }),
        "bench" => a.arg(0, "subcommand").and_then(|s| if s == "ledger" { run_ledger(a.get("--tier").unwrap_or("1k")) } else { Err(Error::invalid_argument("bench", "supported: bench ledger --tier 1k|10k|200k")) }),
        _ => return None,
    })
}
