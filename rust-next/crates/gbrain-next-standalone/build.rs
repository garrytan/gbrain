//! Embeds git short SHA at compile time for `gbrain-next --version` and MCP `serverInfo.build_sha`.

use std::path::Path;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=GBRAIN_NEXT_GIT_SHA");
    let head_path = Path::new("../../../.git/HEAD");
    if head_path.exists() {
        println!("cargo:rerun-if-changed=../../../.git/HEAD");
        if let Ok(head_txt) = std::fs::read_to_string(head_path)
            && let Some(ref_rel) = head_txt.trim().strip_prefix("ref: ")
        {
            let ref_file = format!("../../../.git/{ref_rel}");
            if Path::new(&ref_file).exists() {
                println!("cargo:rerun-if-changed={ref_file}");
            }
            if Path::new("../../../.git/packed-refs").exists() {
                println!("cargo:rerun-if-changed=../../../.git/packed-refs");
            }
        }
    }
    let sha = std::env::var("GBRAIN_NEXT_GIT_SHA")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let out = Command::new("git")
                .args(["rev-parse", "--short=12", "HEAD"])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let raw = String::from_utf8(out.stdout).ok()?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        })
        .unwrap_or_else(|| "unknown".to_owned());
    println!("cargo:rustc-env=GBRAIN_NEXT_GIT_SHA={sha}");
}
