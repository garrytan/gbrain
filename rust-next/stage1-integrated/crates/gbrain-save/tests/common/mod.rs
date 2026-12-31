#![allow(dead_code)]
//! A brain with real repositories. Nothing goes on by itself: a save is committed when the test says so.

use gbrain_records::access::Caller;
use gbrain_records::engine;
use gbrain_records::rows::{Change, Member, Settings, Source};
use gbrain_save::Result;
use gbrain_save::commands::{Who, run};
use gbrain_save::host::Host;
use gbrain_save::page::revision;
use gbrain_sources::{Brain, Options, Place, Push};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

pub const NOW: u64 = 1_790_000_000;
pub const SOURCES: [&str; 3] = ["team", "alice", "bob"];

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type First = Box<dyn FnOnce(&Test)>;
pub struct Test {
    pub brain: Option<Brain>,
    /// Runs once, after a command has looked at the page and before it saves.
    pub first: RefCell<Option<First>>,
    dir: Dir,
}

impl Test {
    pub fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("gbrain-save-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut b = Self {
            brain: None,
            first: RefCell::default(),
            dir: Dir(dir),
        };
        for source in SOURCES {
            std::fs::create_dir_all(b.repo(source)).unwrap();
            b.git(source, &["init", "-q", "-b", "main", "."]);
            // Her own Git, whoever's machine this is.
            b.git(source, &["config", "user.name", "olga"]);
            b.git(source, &["config", "user.email", "olga@example.com"]);
        }
        b.open();
        b.lets_them_in();
        b
    }
    fn lets_them_in(&self) {
        self.set(&Change::PutSettings(Settings {
            owner: "olga".into(),
        }));
        for id in ["olga", "alice", "bob", "carol"] {
            self.set(&Change::PutMember(Member {
                id: id.into(),
                email: format!("{id}@example.com"),
                ..Member::default()
            }));
        }
        for (id, owners) in [("team", &[][..]), ("alice", &["alice"]), ("bob", &["bob"])] {
            self.source(id, owners, false);
        }
    }
    pub fn repo(&self, source: &str) -> PathBuf {
        self.dir.0.join(source)
    }
    fn open(&mut self) {
        self.brain = None;
        let places: Vec<Place> = SOURCES
            .iter()
            .map(|s| Place {
                source: (*s).into(),
                root: self.repo(s),
                branch: "main".into(),
                push: Push::Never,
                stay_out: Vec::new(),
                left: Default::default(),
                remote_had: Vec::new(),
            })
            .collect();
        let engine = engine::Options {
            every: None,
            pages: Some(Arc::new(gbrain_pages::Files)),
            ..engine::Options::default()
        };
        self.brain = Some(
            Brain::open(
                &self.dir.0.join("brain"),
                &places,
                &Options {
                    engine,
                    every: None,
                    keep: Duration::ZERO,
                    ..Options::default()
                },
            )
            .unwrap(),
        );
    }
    /// The brain starts again with one checkout gone.
    pub fn without(&mut self, source: &str) {
        self.brain = None;
        std::fs::rename(self.repo(source), self.dir.0.join("aside")).unwrap();
        self.open();
    }
    /// The store is lost, and made again from the repositories and the file beside it.
    pub fn rebuilt(&mut self) {
        self.brain = None;
        std::fs::remove_file(self.dir.0.join("brain/records.redb")).unwrap();
        self.open();
    }
    /// The machine is lost, and an older backup had nothing that the repositories didn't have.
    pub fn lost(&mut self) {
        self.brain = None;
        std::fs::remove_dir_all(self.dir.0.join("brain")).unwrap();
        self.open();
        self.lets_them_in();
    }
    pub fn brain(&self) -> &Brain {
        self.brain.as_ref().unwrap()
    }
    pub fn git(&self, source: &str, args: &[&str]) -> String {
        let person = [
            "-c",
            "user.name=person",
            "-c",
            "user.email=person@example.com",
        ];
        let out = Command::new("git")
            .current_dir(self.repo(source))
            .args(person)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }
    pub fn set(&self, change: &Change) {
        self.brain().engine().commit(change, None).unwrap();
    }
    pub fn source(&self, id: &str, owners: &[&str], archived: bool) {
        self.set(&Change::PutSource(Source {
            id: id.into(),
            owners: owners.iter().map(|o| (*o).into()).collect(),
            archived,
            ..Source::default()
        }));
    }
    pub fn disable(&self, id: &str) {
        self.set(&Change::PutMember(Member {
            id: id.into(),
            disabled: true,
            ..Member::default()
        }));
    }
    /// Every file of the brain and of its repositories.
    pub fn on_disk(&self) -> BTreeMap<PathBuf, Vec<u8>> {
        let (mut all, mut folders) = (BTreeMap::new(), vec![self.dir.0.clone()]);
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    all.insert(path.clone(), std::fs::read(path).unwrap());
                }
            }
        }
        all
    }
    /// What waits goes into Git, and the brain follows.
    pub fn commit(&self, source: &str) {
        self.brain().round(source).unwrap();
    }
    /// Somebody changes a file and commits it, and the brain doesn't know yet.
    pub fn by_hand(&self, source: &str, slug: &str, text: &str) {
        let path = format!("{slug}.md");
        let file = self.repo(source).join(&path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, text).unwrap();
        self.git(source, &["add", &path]);
        self.git(source, &["commit", "-q", "-m", "by hand"]);
    }
    /// The same after everything that waited, and the brain follows.
    pub fn write(&self, source: &str, slug: &str, text: &str) {
        self.commit(source);
        self.by_hand(source, slug, text);
        self.commit(source);
    }
    pub fn text(&self, source: &str, slug: &str) -> Option<String> {
        self.brain()
            .file(source, &format!("{slug}.md"))
            .unwrap()
            .bytes
            .map(|b| String::from_utf8(b).unwrap())
    }
    /// What Git has.
    pub fn in_git(&self, source: &str, slug: &str) -> Option<String> {
        let path = format!("{slug}.md");
        let is_there = !self.git(source, &["ls-tree", "main", &path]).is_empty();
        is_there.then(|| self.git(source, &["show", &format!("main:{path}")]))
    }
    pub fn revision(&self, source: &str, slug: &str) -> String {
        revision(&self.text(source, slug).unwrap())
    }

    pub fn ask(&self, who: &Who, name: &str, params: Value) -> Result<Value> {
        let named = |name: &str, caller: &Caller| {
            if let Some(first) = self.first.take() {
                first(self);
            }
            let store = &self.brain().engine().store;
            let (now, all) = (store.snapshot().unwrap(), store.newest().readable(caller));
            all.iter()
                .map(u64::from)
                .filter(|n| {
                    now.read_page(caller, *n)
                        .unwrap()
                        .is_some_and(|p| p.title.eq_ignore_ascii_case(name))
                })
                .collect()
        };
        run(
            Host {
                brain: self.brain(),
                named: &named,
            },
            who,
            name,
            &params,
        )
    }
    pub fn ok(&self, who: &Who, name: &str, params: Value) -> Value {
        self.ask(who, name, params.clone())
            .unwrap_or_else(|e| panic!("{name} {params}: {e:?}"))
    }
    pub fn code(&self, who: &Who, name: &str, params: Value) -> String {
        self.ask(who, name, params)
            .map_or_else(|e| e.code.into(), |a| format!("saved: {a}"))
    }
}

/// The key of a member that writes to `source`.
pub fn member(id: &str, source: &str) -> Who {
    Who {
        caller: Caller::member(id),
        source: Some(source.into()),
        key: Some(format!("{id}'s laptop")),
        now: NOW,
        ..Who::default()
    }
}
pub fn local() -> Who {
    Who {
        caller: Caller::local(),
        source: Some("team".into()),
        program: Some("gbrain".into()),
        now: NOW,
        ..Who::default()
    }
}
pub fn with(params: &Value, more: Value) -> Value {
    let mut all = params.as_object().unwrap().clone();
    all.extend(more.as_object().unwrap().clone());
    all.into()
}
pub fn new_page(slug: &str, content: &str, request: &str) -> Value {
    json!({ "slug": slug, "content": content, "request_id": request })
}
/// How a text is saved that an agent wrote.
pub fn by_agent(text: &str) -> String {
    match text
        .strip_prefix("---\n")
        .and_then(|t| t.split_once("---\n"))
    {
        Some((fields, below)) => format!("---\n{fields}trust_tier: agent_written\n---\n{below}"),
        None => format!("---\ntrust_tier: agent_written\n---\n\n{text}"),
    }
}
