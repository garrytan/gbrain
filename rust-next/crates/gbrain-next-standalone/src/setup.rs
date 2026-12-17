//! Isolated `gbrain-next setup claude-code|codex` harness onboarding with coexistence guardrails.

use std::fs;
use std::path::{Path, PathBuf};

use gbrain_next::{Brain, Error, OpenOptions, PutPageRequest};
use gbrain_next_domain::{PageSlug, SourceNamespace};
use gbrain_next_index::SearchRequest;
use serde_json::{Value, json};

/// Parameters controlling `run_setup`.
#[derive(Debug, Clone)]
pub struct SetupOptions {
    /// Target harness (`"claude-code"` or `"codex"`).
    pub harness: String,
    /// Isolated brain directory (default `~/.gbrain-next`, never `~/.gbrain`).
    pub brain_dir: PathBuf,
    /// Registered MCP server name (default `"gbrain-next"`).
    pub server_name: String,
    /// Whether takeover of an existing `gbrain` registration was requested.
    pub takeover: bool,
    /// Explicit consent flag required when `takeover` or `server_name == "gbrain"`.
    pub confirm_takeover: bool,
    /// Directory where sidecar snippet / config file is written.
    pub config_dir: Option<PathBuf>,
    /// Skip throwaway turn-2 recall smoke test.
    pub skip_smoke: bool,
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
    if o.server_name.trim().is_empty() {
        return Err(Error::invalid_argument("name", "must not be empty"));
    }
    let takeover = o.takeover || o.server_name == "gbrain";
    if takeover && !o.confirm_takeover {
        let cmd = format!(
            "gbrain-next setup {h} --name {} --confirm-takeover",
            o.server_name
        );
        return Err(Error::confirmation_required(
            "takeover_confirmation_required",
            "Taking over 'gbrain' MCP registration requires --confirm-takeover, or coexist as 'gbrain-next'.",
            Some(cmd),
        ));
    }
    if o.brain_dir.file_name().is_some_and(|n| n == ".gbrain") && !o.confirm_takeover {
        return Err(Error::confirmation_required(
            "takeover_confirmation_required",
            "Refusing to point setup at legacy ~/.gbrain without --confirm-takeover. Use ~/.gbrain-next.",
            None,
        ));
    }
    let _ = Brain::open(&o.brain_dir, OpenOptions::default())?.doctor()?;
    let bin =
        std::env::current_exe().map_or_else(|_| "gbrain-next".into(), |p| p.display().to_string());
    let bstr = o.brain_dir.display().to_string();
    let sdir = o
        .config_dir
        .clone()
        .unwrap_or_else(|| o.brain_dir.join("setup"));
    fs::create_dir_all(&sdir)?;
    let (spath, body, reg_cmd) = if h == "claude-code" {
        let doc = json!({ "mcpServers": { &o.server_name: { "command": bin, "args": ["serve", "--brain", bstr] } } });
        (
            sdir.join("claude-code-mcp.json"),
            serde_json::to_string_pretty(&doc).unwrap_or_default(),
            format!(
                "claude mcp add --scope user {} -- {bin} serve --brain {bstr}",
                o.server_name
            ),
        )
    } else {
        (
            sdir.join("codex-mcp.toml"),
            format!(
                "[mcp_servers.\"{}\"]\ncommand = {bin:?}\nargs = [\"serve\", \"--brain\", {bstr:?}]\n",
                o.server_name
            ),
            format!(
                "codex mcp add {} -- {bin} serve --brain {bstr}",
                o.server_name
            ),
        )
    };
    fs::write(&spath, body)?;
    let smoke_ok = o.skip_smoke || run_turn2_smoke(&o.brain_dir)?;
    Ok(json!({
        "ok": smoke_ok, "harness": h, "brain_dir": bstr, "server_name": o.server_name,
        "search_mode": "bm25_lexical_keyless", "paid_api_required": false,
        "snippet_path": spath.display().to_string(), "register_command": reg_cmd,
        "turn2_recall_smoke_ok": smoke_ok, "legacy_gbrain_untouched": !takeover,
    }))
}

fn run_turn2_smoke(parent: &Path) -> Result<bool, Error> {
    let dir = parent.join(format!(".setup-smoke-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let res = (|| -> Result<bool, Error> {
        {
            let req = PutPageRequest::new(
                SourceNamespace::new("smoke")?,
                PageSlug::new("turn2-recall-check")?,
                "Turn Two Recall Smoke",
                "# Smoke\n\nCanary zq9471-turn2-recall.",
            );
            Brain::open(&dir, OpenOptions::default())?
                .local()
                .put_page(req)?;
        }
        let hits = Brain::open(&dir, OpenOptions::read_only())?
            .local()
            .search(&SearchRequest::new("zq9471-turn2-recall", 5))?;
        Ok(hits
            .hits
            .first()
            .is_some_and(|h| h.slug.as_str() == "turn2-recall-check"))
    })();
    let _ = fs::remove_dir_all(&dir);
    res
}
