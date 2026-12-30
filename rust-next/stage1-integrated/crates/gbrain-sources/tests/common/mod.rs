#![allow(dead_code)]
//! A real repository beside a brain, and what a person does there.

use gbrain_git::{Base, Bytes, File, Save, Who};
use gbrain_records::access::Caller;
use gbrain_records::engine;
use gbrain_records::files::{Pages, Text};
use gbrain_records::rows::{Change, Fact, Member, Page, Settings, Source};
use gbrain_records::store::{Error, Result};
use gbrain_sources::{Brain, Known, Options, Place, Push, State};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

/// Small files: `private` or `world` in the first line is the mark, `- ` begins a fact, and `!` a file that can't be read.
pub struct Lines;
impl Pages for Lines {
    fn slug(&self, path: &str) -> Option<String> {
        path.strip_suffix(".md").map(str::to_lowercase)
    }
    fn read(
        &self,
        source: &str,
        path: &str,
        bytes: &[u8],
    ) -> std::result::Result<Option<Text>, String> {
        let text = String::from_utf8_lossy(bytes).into_owned();
        if text.starts_with('!') {
            return Err("it starts with !".into());
        }
        let mut t = Text::default();
        let mark = text
            .lines()
            .next()
            .filter(|l| ["private", "world"].contains(l));
        t.content.page = Page {
            source: source.into(),
            slug: self.slug(path).unwrap(),
            kind: "note".into(),
            title: path.into(),
            frontmatter: mark.map_or(Value::Null, |m| json!({ "visibility": m })),
            ..Page::default()
        };
        for f in text.lines().filter_map(|l| l.strip_prefix("- ")) {
            let f = Fact {
                text: f.into(),
                visibility: "world".into(),
                confidence: 1.0,
                ..Fact::default()
            };
            t.content.facts.push((f, None));
        }
        t.content.body.truth = text;
        Ok(Some(t))
    }
}

/// An empty folder that is gone after the test, unless it failed.
pub struct Dir(pub PathBuf);
impl Dir {
    pub fn new(name: &str) -> Self {
        Self::in_folder(&std::env::temp_dir(), name)
    }
    pub fn in_folder(folder: &Path, name: &str) -> Self {
        let d = folder.join(format!("gbrain-sources-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Self(d.canonicalize().unwrap())
    }
    pub fn at(&self, name: &str) -> PathBuf {
        self.0.join(name)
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
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into()
}
/// As an editor saves: beside the file, then in its place.
pub fn edit(at: &Path, text: &str) {
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    let new = at.with_extension("md~");
    std::fs::write(&new, text).unwrap();
    std::fs::rename(new, at).unwrap();
}
pub fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for f in std::fs::read_dir(from).unwrap().flatten() {
        std::fs::copy(f.path(), to.join(f.file_name())).unwrap();
    }
}
pub fn repository(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q", "-b", "main", "."]);
}

pub fn place(source: &str, root: &Path) -> Place {
    Place {
        source: source.into(),
        root: root.into(),
        branch: "main".into(),
        push: Push::Never,
        stay_out: Vec::new(),
        left: Default::default(),
        remote_had: Vec::new(),
    }
}
/// Does nothing by itself.
pub fn quiet() -> Options {
    Options {
        engine: engine::Options {
            cache_bytes: 16 << 20,
            log_bytes: 64 << 10,
            every: None,
            pages: Some(Arc::new(Lines)),
            ..engine::Options::default()
        },
        every: None,
        keep: Duration::ZERO,
        ..Options::default()
    }
}

/// One source `s` in one repository, with `a.md` and `b.md`.
pub struct Test {
    pub b: Option<Brain>,
    pub places: Vec<Place>,
    pub options: Options,
    pub dir: Dir,
}
impl std::ops::Deref for Test {
    type Target = Brain;
    fn deref(&self) -> &Brain {
        self.b.as_ref().unwrap()
    }
}
impl Test {
    pub fn new(name: &str) -> Self {
        let dir = Dir::new(name);
        let repo = dir.at("repo");
        repository(&repo);
        for (path, text) in [
            ("a.md", "text a\n\nend a\n"),
            ("b.md", "text b\n- likes tea\n"),
        ] {
            edit(&repo.join(path), text);
        }
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "start"]);
        let mut t = Self {
            b: None,
            places: vec![place("s", &repo)],
            options: quiet(),
            dir,
        };
        t.open();
        for id in ["alice", "bob", "owner"] {
            t.commit(&Change::PutMember(Member {
                id: id.into(),
                ..Member::default()
            }));
        }
        t.commit(&Change::PutSettings(Settings {
            owner: "owner".into(),
        }));
        t.source("s", "");
        t
    }
    /// Without this row only the command line would read it. `private_to`: whose it is alone, if so.
    pub fn source(&self, id: &str, private_to: &str) {
        self.commit(&Change::PutSource(Source {
            id: id.into(),
            private_to: private_to.into(),
            ..Source::default()
        }));
    }
    pub fn open(&mut self) {
        self.b = None;
        self.b = Some(Brain::open(&self.dir.at("brain"), &self.places, &self.options).unwrap());
    }
    /// Once more from Git and what is beside the store.
    pub fn made_again(&mut self) {
        self.b = None;
        std::fs::remove_file(self.dir.at("brain/records.redb")).unwrap();
        self.open();
    }
    pub fn commit(&self, c: &Change) {
        self.engine().commit(c, None).unwrap();
    }
    pub fn repo(&self) -> PathBuf {
        self.dir.at("repo")
    }

    /// Somebody changes a file and commits it by himself.
    pub fn by_hand(&self, path: &str, text: Option<&str>) {
        let at = self.repo().join(path);
        match text {
            Some(t) => edit(&at, t),
            None => std::fs::remove_file(at).unwrap(),
        }
        git(&self.repo(), &["add", "-A", path]);
        git(&self.repo(), &["commit", "-q", "-m", "by hand"]);
    }
    /// Whoever changes the newest text.
    pub fn newer(&self, id: &str, path: &str, text: Option<&str>) -> Save {
        let base = self.file("s", path).unwrap().base;
        save(id, path, base, text)
    }
    pub fn put(&self, id: &str, path: &str, text: Option<&str>) -> Known {
        self.go(self.newer(id, path, text)).unwrap()
    }
    pub fn go(&self, s: Save) -> Result<Known> {
        self.save("s", s, Value::Null, &|_| Ok(()))
    }
    pub fn state(&self, id: &str) -> State {
        self.known(id).unwrap().unwrap().state
    }
    pub fn commits(&self) {
        self.round("s").unwrap();
    }
    pub fn in_git(&self, path: &str) -> Option<String> {
        let mut c = Command::new("git");
        let out = c
            .current_dir(self.repo())
            .args(["show", &format!("main:{path}")])
            .output()
            .unwrap();
        out.status
            .success()
            .then(|| String::from_utf8(out.stdout).unwrap())
    }
    /// All that Git ever had.
    pub fn history(&self) -> String {
        git(&self.repo(), &["log", "-p", "--all"])
    }
    pub fn text(&self, slug: &str) -> Option<String> {
        let v = self.engine().store.snapshot().unwrap();
        let page = v.unchecked().page_at("s", slug).unwrap()?;
        v.read_body(&Caller::local(), page)
            .unwrap()
            .map(|b| b.truth)
    }
    pub fn sees(&self, who: &str, slug: &str) -> bool {
        let v = self.engine().store.snapshot().unwrap();
        let page = v.unchecked().page_at("s", slug).unwrap();
        page.is_some_and(|p| v.read_page(&Caller::member(who), p).unwrap().is_some())
    }
    /// What people get, without numbers, which a rebuild gives anew.
    pub fn seen(&self) -> String {
        let v = self.engine().store.snapshot().unwrap();
        let r = v.unchecked();
        let mut out = Vec::new();
        r.scan((0, 0), None, |id, _, p: Page| {
            if p.deleted_at.is_none() {
                let truth = r
                    .get::<gbrain_records::rows::Body>(id, 0)?
                    .unwrap_or_default()
                    .truth;
                let facts = r.facts_of(id)?.len();
                let private = p.is_private();
                out.push(format!(
                    "{} from {}, private {private}, waits {}: {truth:?} {facts}",
                    p.slug,
                    p.path,
                    p.waits > 0
                ));
            }
            Ok(true)
        })
        .unwrap();
        out.sort();
        out.push(format!("at {:?}", r.followed("s").unwrap()));
        for w in self.engine().waiting("s").into_values() {
            out.push(format!(
                "waits {} {:?} {:?}",
                w.saving.save.id, w.held, w.saving.save.files
            ));
        }
        out.join("\n")
    }
    pub fn same_again(&mut self) {
        let was = self.seen();
        self.made_again();
        assert_eq!(was, self.seen());
    }
}

pub fn save(id: &str, path: &str, base: Base, text: Option<&str>) -> Save {
    Save {
        id: id.into(),
        files: vec![File {
            path: path.into(),
            bytes: text.map(|t| Bytes(t.into())),
            base,
            from: None,
        }],
        who: Who {
            name: "alice".into(),
            email: "alice@example.com".into(),
        },
        with: "notes".into(),
        why: "she said so".into(),
        at: 1_790_000_000,
        settles: Vec::new(),
        asked: String::new(),
    }
}
pub fn refused<T: std::fmt::Debug>(done: Result<T>) -> String {
    match done {
        Err(Error::Refused(why)) => why,
        other => panic!("{other:?}"),
    }
}
