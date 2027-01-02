#![allow(dead_code)]
//! A real repository, a queue in one file, and what a person does meanwhile.

use gbrain_git::{Base, Bytes, File, Held, InGit, Repo, Save, Step, Who};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

pub const ALICE: &str = "people/alice.md";
pub const BOB: &str = "people/bob.md";
pub const NEW: &str = "notes/new one.md";
pub const A: &str = "---\ntitle: Alice\nvisibility: world\n---\nintro\n\nAlice works at Acme.\n\nShe likes tea.\n\nLast line.\n";
pub const B: &str = "# Bob\n\nBob runs Beta.\n";

/// The same numbers for the same seed, on every machine.
pub struct Random(pub u64);
impl Random {
    pub fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        usize::try_from((z ^ (z >> 31)) % n as u64).unwrap()
    }
}

/// An empty folder that is gone after the test, unless it failed.
pub struct Dir(pub PathBuf);
impl Dir {
    pub fn new(name: &str) -> Self {
        let d = std::env::temp_dir().join(format!("gbrain-git-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Self(d.canonicalize().unwrap())
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

pub fn git(dir: &Path, args: &[&str]) -> String {
    try_git(dir, args).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
}
pub fn try_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut c = Command::new("git");
    c.current_dir(dir).args([
        "-c",
        "user.name=person",
        "-c",
        "user.email=person@example.com",
    ]);
    let out = c
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into())
    }
}
/// As an editor saves: beside the file, then in its place.
pub fn put(at: &Path, text: &str) {
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    let new = at.with_extension("md~");
    std::fs::write(&new, text).unwrap();
    std::fs::rename(new, at).unwrap();
}

pub fn no_step() -> Step {
    Arc::new(|_| ())
}
pub fn start(dir: &Path) {
    start_as(dir, "files");
}
/// Whether this machine's Git can keep branches in a reftable.
pub fn has_reftable() -> bool {
    let out = Command::new("git").args(["init", "-h"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains("--ref-format")
}
/// `refs`: how the repository keeps its branches.
pub fn start_as(dir: &Path, refs: &str) {
    git(dir, &["init", "-q", "-b", "main", "."]);
    if refs == "reftable" {
        git(dir, &["refs", "migrate", "--ref-format=reftable"]);
    }
    for (p, t) in [(ALICE, A), (BOB, B)] {
        put(&dir.join(p), t);
    }
    git(dir, &["add", "."]);
    // Git's housekeeping would go on in the background, while a test copies the repository.
    let quiet = ["-c", "maintenance.auto=false"];
    git(
        dir,
        &[&quiet[..], &["commit", "-q", "-m", "start"]].concat(),
    );
}

pub fn save(id: &str, who: &str, files: &[(&str, Option<&str>, Option<&str>)]) -> Save {
    let bytes = |t: &str| Bytes(t.into());
    let file = |(path, base, new): &(&str, Option<&str>, Option<&str>)| File {
        path: (*path).into(),
        bytes: new.map(bytes),
        base: base.map_or(Base::Nothing, |b| Base::Bytes(bytes(b))),
        from: None,
    };
    Save {
        id: id.into(),
        files: files.iter().map(file).collect(),
        who: Who {
            name: who.into(),
            email: format!("{who}@example.com"),
        },
        with: "notes".into(),
        why: String::new(),
        at: 1_790_000_000,
        settles: Vec::new(),
        asked: String::new(),
    }
}

/// Confirmed saves in one file, a line for each.
pub struct Queue {
    pub dir: PathBuf,
    pub repo: Repo,
    pub waiting: Vec<Save>,
    step: Step,
}
impl Queue {
    /// The repository is in `repo`, everything else beside it.
    pub fn open(dir: &Path, step: Step) -> Self {
        let at = dir.join("queue");
        let text = std::fs::read_to_string(&at).unwrap_or_default();
        let whole = &text[..text.rfind('\n').map_or(0, |n| n + 1)];
        // Written over in place, it would be empty for whoever is killed right then.
        std::fs::write(dir.join("queue.new"), whole).unwrap();
        std::fs::rename(dir.join("queue.new"), &at).unwrap();
        Self {
            waiting: whole
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect(),
            repo: Repo::open(&dir.join("repo"), "main", step.clone()).unwrap(),
            dir: dir.into(),
            step,
        }
    }
    pub fn save(&mut self, s: &Save) {
        s.check().unwrap();
        if self.in_git().contains_key(&s.id) || self.waiting.iter().any(|w| w.id == s.id) {
            return;
        }
        (self.step)("before the queue");
        let mut f = std::fs::File::options()
            .append(true)
            .create(true)
            .open(self.dir.join("queue"))
            .unwrap();
        writeln!(f, "{}", serde_json::to_string(s).unwrap()).unwrap();
        self.waiting.push(s.clone());
        (self.step)("in the queue");
    }
    /// How often each save is in Git.
    pub fn in_git(&self) -> BTreeMap<String, usize> {
        let mut all = BTreeMap::new();
        if let Some(head) = self.repo.head().unwrap() {
            for InGit { id, .. } in self.repo.changed(None, &head).unwrap().saves {
                *all.entry(id).or_default() += 1;
            }
        }
        all
    }
    pub fn pass(&mut self) -> Vec<Held> {
        self.pass_keeping(Duration::ZERO)
    }
    pub fn pass_keeping(&mut self, keep: Duration) -> Vec<Held> {
        loop {
            let (head, in_git) = (self.repo.head().unwrap(), self.in_git());
            let head = head.as_deref();
            let is_in = |id: &str| in_git.contains_key(id);
            let Some(pass) = self
                .repo
                .pass(&self.waiting, head, is_in, |_, _| true, keep)
                .unwrap()
            else {
                continue;
            };
            let in_git = self.in_git();
            let settled: Vec<_> = self
                .waiting
                .iter()
                .filter(|s| in_git.contains_key(&s.id))
                .flat_map(|s| s.settles.clone())
                .collect();
            self.waiting
                .retain(|s| !in_git.contains_key(&s.id) && !settled.contains(&s.id));
            let rest: String = self
                .waiting
                .iter()
                .map(|s| serde_json::to_string(s).unwrap() + "\n")
                .collect();
            std::fs::write(self.dir.join("queue.new"), rest).unwrap();
            (self.step)("shorter queue written");
            std::fs::rename(self.dir.join("queue.new"), self.dir.join("queue")).unwrap();
            (self.step)("shorter queue in place");
            return pass.held;
        }
    }
}
