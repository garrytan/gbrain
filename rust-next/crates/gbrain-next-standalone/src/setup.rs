//! Isolated `gbrain-next setup claude-code|codex` harness onboarding with coexistence guardrails.

use std::fs;
use std::path::{Path, PathBuf};

use gbrain_next::{Brain, Error, OpenOptions, PutPageRequest};
use gbrain_next_domain::{PageSlug, SourceNamespace};
use gbrain_next_index::SearchRequest;
use gbrain_next_storage::DurabilityMode;
use serde_json::{Value, json};

/// Parameters controlling `run_setup`.
#[derive(Debug, Clone)]
pub struct SetupOptions {
    /// Target harness (`claude-code` or `codex`).
    pub harness: String,
    /// Isolated brain directory.
    pub brain_dir: PathBuf,
    /// Registered MCP server name.
    pub server_name: String,
    /// Takeover flag.
    pub takeover: bool,
    /// Explicit takeover consent flag.
    pub confirm_takeover: bool,
    /// Optional snippet directory.
    pub config_dir: Option<PathBuf>,
    /// Skip throwaway turn-2 smoke test.
    pub skip_smoke: bool,
    /// Durability mode for opening the brain and generated MCP args.
    pub durability: DurabilityMode,
}

/// Runs isolated setup for Claude Code or Codex, enforcing exit-3 takeover consent.
pub fn run_setup(o: &SetupOptions) -> Result<Value, Error> {
    let h = o.harness.as_str();
    if h != "claude-code" && h != "codex" {
        return Err(Error::invalid_argument(
            "harness",
            format!("expected claude-code|codex, got '{h}'"),
        ));
    }
    let sn = o.server_name.trim();
    if sn.is_empty()
        || sn.len() > 64
        || !sn
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(Error::invalid_argument(
            "name",
            "expected 1..=64 ASCII [A-Za-z0-9_-]",
        ));
    }
    let takeover = o.takeover || sn == "gbrain";
    if takeover && !o.confirm_takeover {
        let cmd = format!("gbrain-next setup {h} --name {sn} --confirm-takeover");
        let msg = "Taking over 'gbrain' MCP registration requires --confirm-takeover, or coexist as 'gbrain-next'.";
        return Err(Error::confirmation_required(
            "takeover_confirmation_required",
            msg,
            Some(cmd),
        ));
    }
    let abs_dir = if o.brain_dir.is_absolute() {
        o.brain_dir.clone()
    } else {
        std::env::current_dir()?.join(&o.brain_dir)
    };
    let resolved = fs::canonicalize(&abs_dir).unwrap_or_else(|_| abs_dir.clone());
    let is_legacy = abs_dir.file_name().is_some_and(|n| n == ".gbrain")
        || resolved.file_name().is_some_and(|n| n == ".gbrain");
    if is_legacy && !o.confirm_takeover {
        let msg = "Refusing to point setup at legacy ~/.gbrain without --confirm-takeover. Use ~/.gbrain-next.";
        return Err(Error::confirmation_required(
            "takeover_confirmation_required",
            msg,
            None,
        ));
    }
    let open_opts = OpenOptions::default().with_durability(o.durability);
    let _ = Brain::open(&abs_dir, open_opts)?.doctor()?;
    let canonical_dir = fs::canonicalize(&abs_dir).unwrap_or(abs_dir);
    let bin =
        std::env::current_exe().map_or_else(|_| "gbrain-next".into(), |p| p.display().to_string());
    let bstr = canonical_dir.display().to_string();
    let sq = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
    let tq = |s: &str| serde_json::to_string(s).unwrap_or_default();
    let sdir = o
        .config_dir
        .clone()
        .unwrap_or_else(|| canonical_dir.join("setup"));
    fs::create_dir_all(&sdir)?;
    let mut mcp_args = vec!["serve".to_owned(), "--brain".to_owned(), bstr.clone()];
    let dur_tail = if o.durability == DurabilityMode::Barrier {
        mcp_args.push("--durability".into());
        mcp_args.push("barrier".into());
        " --durability barrier"
    } else {
        ""
    };
    let (spath, body, reg_cmd) = if h == "claude-code" {
        let doc = json!({ "mcpServers": { sn: { "command": bin, "args": mcp_args } } });
        let cmd = format!(
            "claude mcp add --scope user {sn} -- {} serve --brain {}{dur_tail}",
            sq(&bin),
            sq(&bstr)
        );
        (
            sdir.join("claude-code-mcp.json"),
            serde_json::to_string_pretty(&doc).unwrap_or_default(),
            cmd,
        )
    } else {
        let toml_args = mcp_args
            .iter()
            .map(|a| tq(a))
            .collect::<Vec<_>>()
            .join(", ");
        let toml = format!(
            "[mcp_servers.{sn}]\ncommand = {}\nargs = [{toml_args}]\n",
            tq(&bin)
        );
        let cmd = format!(
            "codex mcp add {sn} -- {} serve --brain {}{dur_tail}",
            sq(&bin),
            sq(&bstr)
        );
        (sdir.join("codex-mcp.toml"), toml, cmd)
    };
    fs::write(&spath, body)?;
    let smoke_ok = o.skip_smoke || run_turn2_smoke(&canonical_dir, o.durability)?;
    Ok(json!({
        "ok": smoke_ok, "harness": h, "brain_dir": bstr, "server_name": sn,
        "search_mode": "bm25_lexical_keyless", "paid_api_required": false,
        "snippet_path": spath.display().to_string(), "register_command": reg_cmd,
        "turn2_recall_smoke_ok": smoke_ok, "legacy_gbrain_untouched": !(takeover || is_legacy),
    }))
}

fn run_turn2_smoke(parent: &Path, durability: DurabilityMode) -> Result<bool, Error> {
    let dir = parent.join(format!(".setup-smoke-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let res = (|| -> Result<bool, Error> {
        let req = PutPageRequest::new(
            SourceNamespace::new("smoke")?,
            PageSlug::new("turn2-recall-check")?,
            "Turn Two Recall Smoke",
            "# Smoke\n\nCanary zq9471-turn2-recall.",
        );
        Brain::open(&dir, OpenOptions::default().with_durability(durability))?
            .local()
            .put_page(req)?;
        let res = Brain::open(&dir, OpenOptions::read_only())?
            .local()
            .search(&SearchRequest::new("zq9471-turn2-recall", 5))?;
        Ok(res
            .hits
            .first()
            .is_some_and(|h| h.slug.as_str() == "turn2-recall-check"))
    })();
    let _ = fs::remove_dir_all(&dir);
    res
}
