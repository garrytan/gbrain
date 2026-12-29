//! Puts the commit and the gbrain release the program was built from into it, so an answer can say which engine gave it.

use std::process::Command;

/// Of the whole repository.
const RELEASE: &str = "../../../../VERSION";

fn git(args: &[&str]) -> Option<String> {
    let done = Command::new("git").args(args).output().ok()?;
    done.status
        .success()
        .then(|| String::from_utf8_lossy(&done.stdout).trim().to_owned())
}

fn main() {
    for code in [
        "build.rs",
        "src",
        "Cargo.toml",
        "../gbrain-records/src",
        "../gbrain-search/src",
        "../gbrain-steps/src",
        "../gbrain-wal/src",
        "../../Cargo.lock",
        RELEASE,
    ] {
        println!("cargo:rerun-if-changed={code}");
    }
    for file in ["HEAD", "logs/HEAD"] {
        if let Some(path) =
            git(&["rev-parse", "--git-path", file]).filter(|p| std::path::Path::new(p).exists())
        {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    let release = std::fs::read_to_string(RELEASE).unwrap_or_default();
    println!("cargo:rustc-env=GBRAIN_RELEASE={}", release.trim());
    let commit = git(&["rev-parse", "HEAD"]).map_or_else(
        || "unknown".to_owned(),
        |commit| {
            let changed =
                git(&["status", "--porcelain", "--", "../.."]).is_none_or(|s| !s.is_empty());
            if changed {
                format!("{commit}-changed")
            } else {
                commit
            }
        },
    );
    println!("cargo:rustc-env=GBRAIN_ENGINE_COMMIT={commit}");
}
