//! How much memory making the indexes of a whole brain takes. It is a fixed amount, however much text the brain has.
#![cfg(target_os = "linux")]

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");
const PAGES: usize = 240;
const WORDS: usize = 12_000;

fn git(dir: &Path, args: &[&str]) {
    let who = ["-c", "user.name=person", "-c", "user.email=person@example.com"];
    let out = Command::new("git").current_dir(dir).args(who).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// The most it had at once, in megabytes.
fn most(mut child: std::process::Child) -> usize {
    let (status, mut most) = (format!("/proc/{}/status", child.id()), 0);
    while child.try_wait().unwrap().is_none() {
        let said = std::fs::read_to_string(&status).unwrap_or_default();
        let kb = said.lines().find_map(|l| l.strip_prefix("VmHWM:")?.trim().strip_suffix(" kB")?.parse().ok());
        most = most.max(kb.unwrap_or(0));
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(child.wait().unwrap().success());
    most / 1000
}

#[test]
fn a_start_with_everything_to_index_keeps_little_of_it_in_memory() {
    let dir = std::env::temp_dir().join(format!("gbrain-start-memory-{}", std::process::id()));
    let pages = dir.join("pages");
    std::fs::create_dir_all(&pages).unwrap();
    git(&pages, &["init", "-q", "-b", "main", "."]);
    for page in 0..PAGES {
        let words: Vec<String> = (0..WORDS).map(|w| format!("w{:x}", page * WORDS + w)).collect();
        let lines: Vec<String> = words.chunks(12).map(|l| l.join(" ")).collect();
        std::fs::write(pages.join(format!("p{page}.md")), format!("# P{page}\n\n{}\n", lines.join("\n\n"))).unwrap();
    }
    git(&pages, &["add", "."]);
    git(&pages, &["commit", "-q", "-m", "pages"]);
    std::fs::write(dir.join("sources.json"), format!(r#"[{{"source":"team","root":"{}","branch":"main"}}]"#, pages.display())).unwrap();
    let child = Command::new(PROGRAM)
        .args(["create", "brain", "--columns", r#"{"tiny_4":4}"#, "--sources", "sources.json"])
        .current_dir(&dir)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let most = most(child);
    std::fs::remove_dir_all(&dir).unwrap();
    println!("{most} MB");
    assert!(most < 500, "{most} MB");
}
