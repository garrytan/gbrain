#![allow(dead_code)]
//! A made-up brain that follows the repositories of a small team.

use gbrain_query::brain::{Brain, Columns};
use gbrain_query::records::Records;
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Member, Settings, Source};
use gbrain_sources::Place;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Command;

pub struct Test {
    brain: Option<Brain>,
    pub dir: PathBuf,
}
impl Drop for Test {
    fn drop(&mut self) {
        self.brain = None;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Test {
    /// Everybody reads `team`. `alice` and `bob` each have a source of their own, and olga owns the brain.
    pub fn new(name: &str) -> Self {
        Self::after(name, |_| {})
    }
    /// What is committed before the brain first reads it keeps the times of its commits.
    pub fn after(name: &str, commits: impl FnOnce(&Self)) -> Self {
        let dir = std::env::temp_dir().join(format!("gbrain-recall-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let places: Vec<Place> = ["team", "alice", "bob"]
            .iter()
            .map(|source| serde_json::from_value(json!({ "source": source, "root": dir.join(source), "branch": "main" })).unwrap())
            .collect();
        let mut t = Self { brain: None, dir };
        for place in &places {
            std::fs::create_dir_all(&place.root).unwrap();
            t.git(&place.source, &["init", "-q", "-b", "main", "."]);
        }
        commits(&t);
        t.brain = Some(Brain::following(&t.dir.join("brain"), &Columns::new(), &places).unwrap());
        t.set(&Change::PutSettings(Settings { owner: "olga".into() }));
        for id in ["olga", "alice", "bob"] {
            t.set(&Change::PutMember(Member { id: id.into(), email: format!("{id}@example.com"), ..Member::default() }));
        }
        t.source("team", &[], false);
        t.source("alice", &["alice"], false);
        t.source("bob", &["bob"], false);
        t
    }
    pub fn brain(&self) -> &Brain {
        self.brain.as_ref().unwrap()
    }
    pub fn set(&self, change: &Change) {
        self.brain().records.engine().commit(change, None).unwrap();
        self.brain().index_changed().unwrap();
    }
    pub fn source(&self, id: &str, owners: &[&str], archived: bool) {
        self.set(&Change::PutSource(Source { id: id.into(), owners: owners.iter().map(|o| (*o).into()).collect(), archived, ..Source::default() }));
    }
    pub fn git(&self, source: &str, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(self.dir.join(source))
            .args(["-c", "user.name=person", "-c", "user.email=person@example.com"])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }
    /// Somebody writes a file and commits it, and the brain follows.
    pub fn write(&self, source: &str, slug: &str, text: &str) {
        let Records::Followed(brain) = &self.brain().records else { unreachable!() };
        brain.round(source).unwrap();
        let file = self.dir.join(source).join(format!("{slug}.md"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, text).unwrap();
        self.git(source, &["add", "-A"]);
        self.git(source, &["commit", "-q", "-m", "by hand"]);
        brain.round(source).unwrap();
        self.brain().index_changed().unwrap();
    }
    pub fn run(&self, who: &str, name: &str, params: &Value) -> Value {
        let key = json!({ "name": "laptop", "source": match who { "olga" => Some("team"), "nobody" => None, who => Some(who) } });
        self.brain().command(caller(self.brain(), who), serde_json::from_value(key).unwrap(), name, params).unwrap()
    }
    pub fn ok(&self, who: &str, name: &str, params: &Value) -> Value {
        let mut params = params.clone();
        params["request_id"] = params.to_string().into();
        let params = &params;
        let said = self.run(who, name, params);
        assert!(said["answer"].is_object(), "{name} {params}: {said}");
        said["answer"].clone()
    }
    /// The id of the new fact.
    pub fn remember(&self, who: &str, fact: &str, more: Value) -> String {
        let mut params = json!({ "fact": fact, "provenance": "a talk" });
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let said = self.ok(who, "remember", &params);
        said["id"].as_str().unwrap_or_else(|| panic!("{said}")).into()
    }
}

/// `nobody` is an agent that nobody gave a name.
pub fn caller(brain: &Brain, who: &str) -> Caller {
    match who {
        "local" => Caller::local(),
        "nobody" => brain.unnamed(),
        member => Caller::member(member),
    }
}
