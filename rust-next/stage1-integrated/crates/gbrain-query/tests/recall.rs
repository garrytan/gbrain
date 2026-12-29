//! What is remembered, for whom, through the brain that the engine serves: facts are saved and changed with the commands, or in a file by hand.

use gbrain_query::brain::{Brain, Columns};
use gbrain_query::recall::{Recall, Recalled};
use gbrain_query::records::Records;
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Member, Settings, Source};
use gbrain_records::store::Error;
use gbrain_sources::Place;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

struct Test {
    brain: Option<Brain>,
    dir: PathBuf,
}
impl Drop for Test {
    fn drop(&mut self) {
        self.brain = None;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Test {
    /// Everybody reads `team`. `alice` and `bob` each have a source of their own, and olga owns the brain.
    fn new(name: &str) -> Self {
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
    fn brain(&self) -> &Brain {
        self.brain.as_ref().unwrap()
    }
    fn set(&self, change: &Change) {
        self.brain().records.engine().commit(change, None).unwrap();
        self.brain().index_changed().unwrap();
    }
    fn source(&self, id: &str, owners: &[&str], archived: bool) {
        self.set(&Change::PutSource(Source { id: id.into(), owners: owners.iter().map(|o| (*o).into()).collect(), archived, ..Source::default() }));
    }
    fn git(&self, source: &str, args: &[&str]) {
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
    fn write(&self, source: &str, slug: &str, text: &str) {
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
    fn run(&self, who: &str, name: &str, params: &Value) -> Value {
        let key = json!({ "name": "laptop", "source": if who == "olga" { "team" } else { who } });
        self.brain().command(caller(self.brain(), who), serde_json::from_value(key).unwrap(), name, params).unwrap()
    }
    fn ok(&self, who: &str, name: &str, params: &Value) -> Value {
        let mut params = params.clone();
        params["request_id"] = params.to_string().into();
        let params = &params;
        let said = self.run(who, name, params);
        assert!(said["answer"].is_object(), "{name} {params}: {said}");
        said["answer"].clone()
    }
    /// The id of the new fact.
    fn remember(&self, who: &str, fact: &str, more: Value) -> String {
        let mut params = json!({ "fact": fact, "provenance": "a talk" });
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let said = self.ok(who, "remember", &params);
        said["id"].as_str().unwrap_or_else(|| panic!("{said}")).into()
    }
    fn recall(&self, who: &str, ask: &Recall) -> Recalled {
        let brain = self.brain();
        brain.recall(|| caller(brain, who), ask).unwrap().1
    }
    fn texts(&self, who: &str, ask: &Recall) -> Vec<String> {
        self.recall(who, ask).facts.into_iter().map(|f| f.fact).collect()
    }
}

/// `nobody` is an agent that nobody gave a name.
fn caller(brain: &Brain, who: &str) -> Caller {
    match who {
        "local" => Caller::local(),
        "nobody" => brain.unnamed(),
        member => Caller::member(member),
    }
}
fn all() -> Recall {
    Recall { limit: 50, ..Recall::default() }
}
fn about(entity: &str) -> Recall {
    Recall { entity: Some(entity.into()), ..all() }
}
fn asks(question: &str) -> Recall {
    Recall { question: Some(question.into()), ..all() }
}
fn team() -> Value {
    json!({ "source_id": "team" })
}
fn names(r: &Recalled) -> Vec<String> {
    r.could_be.iter().map(|n| format!("{}/{}", n.source_id, n.entity_slug)).collect()
}

#[test]
fn a_fact_is_told_from_its_save_on_until_it_is_forgotten() {
    let t = Test::new("saved");
    let old = t.remember("olga", "Alice Example lives in Lisbon.", json!({ "source_id": "team", "entity": "people/alice-example", "valid_from": "2026-01-05" }));
    let tea = t.remember("olga", "She drinks green tea.", json!({ "source_id": "team", "entity": "people/alice-example", "valid_from": "2026-03-01" }));
    t.remember("olga", "Widget-Co ships on Fridays.", json!({ "source_id": "team", "entity": "companies/widget-co", "valid_from": "2026-02-01" }));
    assert_eq!(t.texts("bob", &all()), ["She drinks green tea.", "Widget-Co ships on Fridays.", "Alice Example lives in Lisbon."]);
    assert_eq!(t.texts("bob", &Recall { limit: 1, ..all() }), ["She drinks green tea."]);
    for name in ["people/alice-example", "alice-example", "Alice Example"] {
        assert_eq!(t.texts("bob", &about(name)), ["She drinks green tea.", "Alice Example lives in Lisbon."], "{name}");
    }
    assert_eq!(t.texts("bob", &about("people/nobody-here")), [""; 0]);
    let found = t.recall("bob", &asks("Where does Alice live, in Lisbon?"));
    assert_eq!(found.facts[0].fact_id, old);
    assert_eq!((found.facts[0].entity_slug.as_deref(), found.facts[0].source_id.as_str()), (Some("people/alice-example"), "team"));
    assert!(found.facts[0].relevance.unwrap() >= 0.34 && found.facts[0].created_at.is_some());
    assert_eq!(found.facts[0].said["source"], "a talk");
    assert_eq!(t.texts("bob", &Recall { grep: Some("GREEN".into()), ..all() }), ["She drinks green tea."]);

    // Another one takes its place.
    let new = t.remember("olga", "Alice Example lives in Porto.", json!({ "source_id": "team", "entity": "people/alice-example", "valid_from": "2026-04-01", "replaces": old }));
    assert_eq!(t.texts("bob", &about("alice-example")), ["Alice Example lives in Porto.", "She drinks green tea."]);
    let history = t.recall("bob", &Recall { include_expired: true, ..about("alice-example") });
    let gone = history.facts.iter().find(|f| f.fact_id == old).unwrap();
    assert_eq!(gone.superseded_by.as_ref(), Some(&new));

    t.ok("olga", "forget", &json!({ "id": tea }));
    assert_eq!(t.texts("bob", &about("alice-example")), ["Alice Example lives in Porto."]);
    assert_eq!(t.texts("bob", &asks("green tea")), [""; 0]);
}

#[test]
fn nobody_hears_of_a_fact_he_may_not_read() {
    let t = Test::new("private");
    t.remember("alice", "The secret launch is on Monday.", json!({ "entity": "projects/launch" }));
    t.remember("olga", "The launch has a budget.", json!({ "source_id": "team", "entity": "projects/launch" }));
    let everything = |who: &str| [all(), about("projects/launch"), about("launch"), asks("secret launch Monday"), Recall { grep: Some("secret".into()), ..all() }].map(|ask| t.recall(who, &ask));
    for who in ["alice", "local"] {
        assert_eq!(everything(who).map(|r| r.facts.len()), [2, 2, 2, 1, 1], "{who}");
    }
    for who in ["bob", "nobody", "stranger"] {
        for r in everything(who) {
            assert!(!serde_json::to_string(&r).unwrap().contains("secret"), "{who}: {r:?}");
        }
    }
    // It leaves no trace: he gets the same as in a brain without it.
    let without = Test::new("without");
    without.remember("olga", "The launch has a budget.", json!({ "source_id": "team", "entity": "projects/launch" }));
    for ask in [about("launch"), asks("secret launch Monday"), asks("launch budget")] {
        let seen = |t: &Test| t.recall("bob", &ask).facts.into_iter().map(|f| (f.fact, f.entity_slug, f.relevance)).collect::<Vec<_>>();
        assert_eq!(seen(&t), seen(&without));
    }
    // The page a fact is on is private, or gone.
    t.write("team", "notes/plan", "---\nvisibility: private\n---\n# Plan\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | The plan has a flaw | fact | 1.0 | world | high | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->\n");
    assert_eq!(t.texts("bob", &asks("the plan has a flaw")), [""; 0]);
    assert_eq!(t.texts("local", &asks("the plan has a flaw")), ["The plan has a flaw"]);
    assert_eq!(t.recall("local", &asks("the plan has a flaw")).facts[0].visibility, "private");
    t.source("team", &[], true);
    assert_eq!(t.texts("local", &asks("the plan has a flaw")), [""; 0]);
    assert_eq!(t.texts("alice", &all()), ["The secret launch is on Monday."]);
}

#[test]
fn a_private_page_is_not_found_out_by_its_name() {
    let t = Test::new("name");
    for slug in ["projects/merger", "projects/picnic"] {
        t.remember("olga", "It starts in May.", json!({ "source_id": "team", "entity": slug }));
    }
    let bare = ["merger", "picnic"].map(|name| t.remember("olga", "It needs a budget.", json!({ "source_id": "team", "entity": name })));
    t.write("team", "projects/merger", "---\ntitle: Falcon\nvisibility: private\n---\n# Falcon\n");
    // What bob hears when he forgets one doesn't tell the names apart.
    let key = || serde_json::from_value(json!({ "name": "desk", "source": "team" })).unwrap();
    let forget = |id: String| t.brain().command(caller(t.brain(), "bob"), key(), "forget", &json!({ "id": id, "request_id": id })).unwrap();
    let [merger, picnic] = bare.map(|id| forget(id)["answer"]["notices"].clone());
    assert_eq!((&merger, &merger[0]["code"]), (&picnic, &json!("forgotten_everywhere")));
    for is_deleted in [false, true] {
        if is_deleted {
            let read = t.run("olga", "get_page", &json!({ "source_id": "team", "slug": "projects/merger", "include_content": true }));
            t.ok("olga", "delete_page", &json!({ "source_id": "team", "slug": "projects/merger", "expected_revision": read["answer"]["revision"] }));
        }
        for who in ["bob", "nobody", "alice"] {
            for form in ["projects/NAME", "NAME", "Name"] {
                for expired in [false, true] {
                    // Everything but the id, with the two names made one.
                    let told = |name: &str| {
                        let title = name[..1].to_uppercase() + &name[1..];
                        let mut r = t.recall(who, &Recall { include_expired: expired, ..about(&form.replace("NAME", name).replace("Name", &title)) });
                        r.facts.iter_mut().for_each(|f| (f.fact_id, f.created_at) = Default::default());
                        serde_json::to_string(&r).unwrap().replace(name, "NAME")
                    };
                    assert_eq!(told("merger"), told("picnic"), "{who} {form} {is_deleted}");
                    assert!(told("picnic").contains("It starts in May."));
                }
            }
            assert_eq!(t.recall(who, &about("Falcon")), Recalled::default(), "{who}");
        }
        for name in ["projects/merger", "merger", "Falcon"] {
            assert_eq!(t.texts("local", &about(name)).len(), usize::from(!is_deleted), "{name}");
        }
    }
}

#[test]
fn nothing_tells_how_many_facts_he_does_not_see() {
    let t = Test::new("count");
    let row = |n: u32, claim: &str, visibility: &str, more: &str| format!("| {n} | {claim} | fact | 0.9 | {visibility} | high | 2026-01-01 | {more} |\n");
    let rows = [
        row(1, "Ada is moving away", "private", " | chat | "),
        row(2, "~~Ada lives in Rome~~", "world", "2026-02-01 | chat | Superseded by #3, superseded by #14"),
        row(3, "Ada lives in Oslo", "world", " | chat | said at lunch"),
    ];
    t.write("team", "people/ada-moss", &format!("---\ntitle: Ada Moss\n---\n# Ada Moss\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n{}<!--- gbrain:facts:end -->\n", rows.concat()));
    let ask = Recall { include_expired: true, ..about("Ada Moss") };
    // Only who owns the brain hears where a fact is from.
    let said = |who: &str| t.recall(who, &ask).facts.into_iter().filter_map(|f| f.said["context"].as_str().map(String::from)).collect::<BTreeSet<_>>();
    assert!(said("local").contains("Superseded, superseded"), "{:?}", said("local"));
    assert!(said("local").contains("said at lunch"));
    for who in ["local", "olga", "bob", "nobody"] {
        assert!(!serde_json::to_string(&t.recall(who, &ask)).unwrap().contains('#'), "{who}");
    }

    // The ids of facts that are saved one after the other have nothing of the order.
    let ids: Vec<u32> = (0..12)
        .map(|n| t.remember("olga", &format!("Cup {n} is blue."), team()))
        .map(|id| u32::from_str_radix(id.split_once('-').unwrap().0, 16).unwrap())
        .collect();
    assert!(ids.iter().any(|id| *id > 1 << 16), "{ids:?}");
    assert!(ids.windows(2).any(|w| w[0] > w[1]) && ids.windows(2).all(|w| w[0].abs_diff(w[1]) > 1), "{ids:?}");
}

#[test]
fn a_name_that_two_have_is_asked_back() {
    let t = Test::new("names");
    t.write("team", "people/sam-lee", "---\ntitle: Sam Lee\n---\nThe one from Oslo.\n");
    t.write("team", "clients/sam-lee", "---\ntitle: Sam Lee\n---\nThe one from Rome.\n");
    t.remember("olga", "Sam plays chess.", json!({ "source_id": "team", "entity": "people/sam-lee" }));
    assert_eq!(t.texts("bob", &about("Sam Lee")), ["Sam plays chess."]);
    t.remember("olga", "Sam owes us a call.", json!({ "source_id": "team", "entity": "clients/sam-lee" }));
    let asked_back = t.recall("bob", &about("Sam Lee"));
    assert!(asked_back.facts.is_empty());
    assert_eq!(names(&asked_back), ["team/clients/sam-lee", "team/people/sam-lee"]);
    assert_eq!(t.texts("bob", &about("people/sam-lee")), ["Sam plays chess."]);

    // What alice alone knows of somebody in the shared source is about the same person. Bob doesn't hear that she knows anything.
    t.remember("alice", "Sam likes jazz.", json!({ "entity": "people/sam-lee" }));
    assert_eq!(t.recall("alice", &about("people/sam-lee")).facts.len(), 2);
    assert_eq!(t.texts("bob", &about("people/sam-lee")), ["Sam plays chess."]);
    // A namesake that only she knows makes nothing unclear for him.
    t.remember("olga", "Kim runs the lab.", json!({ "source_id": "team", "entity": "people/kim-roe" }));
    t.remember("alice", "Kim is a dog.", json!({ "entity": "pets/kim-roe" }));
    assert_eq!(names(&t.recall("alice", &about("Kim Roe"))), ["alice/pets/kim-roe", "team/people/kim-roe"]);
    assert_eq!(t.texts("bob", &about("Kim Roe")), ["Kim runs the lab."]);

    // Called by another name, it is still everything that he may read about that one, whether his own source has a page of it or not.
    t.write("team", "people/jo-example", "---\ntitle: Jo Example\naliases: [Joey]\n---\nShe builds bridges.\n");
    t.remember("olga", "Jo is on leave.", json!({ "source_id": "team", "entity": "people/jo-example" }));
    t.remember("alice", "Jo owes me lunch.", json!({ "entity": "people/jo-example" }));
    t.remember("bob", "Jo hates heights.", json!({ "entity": "people/jo-example" }));
    for has_page in [false, true] {
        if has_page {
            t.write("alice", "people/jo-example", "---\ntitle: My notes on her\n---\nCall her.\n");
        }
        for name in ["people/jo-example", "Jo Example", "joey"] {
            let known = |who: &str| t.texts(who, &about(name)).into_iter().collect::<BTreeSet<_>>();
            assert_eq!(known("alice"), ["Jo is on leave.", "Jo owes me lunch."].map(String::from).into(), "{name} {has_page}");
            assert_eq!(known("nobody"), ["Jo is on leave.".to_owned()].into(), "{name} {has_page}");
            assert_eq!(known("local").len(), 3, "{name} {has_page}");
        }
    }
}

#[test]
fn a_fact_keeps_when_it_was_saved() {
    let t = Test::new("when");
    t.write("team", "people/ada-moss", "---\ntitle: Ada Moss\n---\n# Ada Moss\n");
    let id = t.remember("olga", "Ada keeps bees.", json!({ "source_id": "team", "entity": "people/ada-moss" }));
    let before = t.recall("bob", &about("Ada Moss"));
    assert_eq!((before.facts.len(), &before.facts[0].fact_id), (1, &id));
    // Longer than the second in which it was saved.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let Records::Followed(brain) = &t.brain().records else { unreachable!() };
    brain.round("team").unwrap();
    let file = std::fs::read_to_string(t.dir.join("team/people/ada-moss.md")).unwrap();
    assert!(file.contains("Ada keeps bees."), "{file}");
    t.write("team", "people/ada-moss", &(file + "\nMore.\n"));
    assert_eq!(t.recall("bob", &about("Ada Moss")), before);
}

#[test]
fn a_purged_page_takes_its_facts_out_of_every_answer() {
    let dir = std::env::temp_dir().join(format!("gbrain-recall-purged-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let brain = Brain::create(&dir, &Columns::new()).unwrap();
    let save = |change: Value| brain.save(&serde_json::from_value(change).unwrap(), &BTreeMap::new()).unwrap();
    save(json!({ "PutSettings": { "owner": "olga" } }));
    save(json!({ "PutMember": { "id": "olga", "email": "olga@example.com" } }));
    save(json!({ "PutSource": { "id": "team" } }));
    save(json!({ "PutPage": {
        "page": { "source": "team", "slug": "people/ada-moss", "kind": "person", "title": "Ada Moss", "revision": "r1", "content_hash": "h1", "frontmatter": {} },
        "body": { "truth": "She keeps bees.", "timeline": "" }, "chunks": [], "links": [], "entries": [], "expected_revision": null, "at": "2024-05-06T07:08:09Z" } }));
    let fact = json!({ "source": "team", "text": "Ada keeps bees", "kind": "fact", "visibility": "world", "created_at": "2024-05-06T07:08:09Z" });
    save(json!({ "PutFact": { "fact": fact, "page": "people/ada-moss", "about": "people/ada-moss" } }));
    let told = |ask: &Recall| brain.recall(Caller::local, ask).unwrap().1.facts;
    // It has the time that it came with.
    assert_eq!(told(&about("Ada Moss"))[0].created_at.as_deref(), Some("2024-05-06T07:08:09Z"));
    brain.purge("team", "people/ada-moss").unwrap();
    for ask in [about("Ada Moss"), about("people/ada-moss"), asks("who keeps bees"), Recall { include_expired: true, ..all() }] {
        assert_eq!(told(&ask), [], "{ask:?}");
    }
    drop(brain);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_fact_written_in_a_file_is_told_and_goes_with_its_page() {
    let t = Test::new("file");
    let page = |rows: &str| {
        format!("---\ntitle: Ada Moss\n---\n# Ada Moss\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n{rows}<!--- gbrain:facts:end -->\n")
    };
    let dated = "| 1 | Ada founded Acme-Example | fact | 0.9 | world | high | 2020-01-01 |  | chat |  |\n";
    let undated = "| 2 | Ada keeps bees | fact | 0.9 | world | low |  |  | chat |  |\n";
    let private = "| 3 | Ada is moving away | fact | 0.9 | private | high | 2026-01-01 |  | chat |  |\n";
    t.write("team", "people/ada-moss", &page(&[dated, undated].concat()));
    let first = t.recall("bob", &about("Ada Moss"));
    assert_eq!(first.facts.len(), 2);
    assert!(first.facts.iter().all(|f| f.created_at.is_some() && f.page.as_deref() == Some("people/ada-moss")), "{first:?}");
    let since = Recall { since: Some(1_700_000_000), ..about("Ada Moss") };
    assert_eq!(t.texts("bob", &since), [""; 0]);
    assert_eq!(t.texts("bob", &Recall { include_undated: true, ..since }), ["Ada keeps bees"]);

    t.write("team", "people/ada-moss", &(page(&[dated, undated, private].concat()) + "\nMore.\n"));
    assert_eq!(t.recall("bob", &about("Ada Moss")), first);
    assert_eq!(t.recall("local", &about("Ada Moss")).facts.len(), 3);

    t.write("team", "people/ada-moss", &page(dated));
    assert_eq!(t.texts("bob", &about("Ada Moss")), ["Ada founded Acme-Example"]);
    std::fs::remove_file(t.dir.join("team/people/ada-moss.md")).unwrap();
    t.write("team", "notes/other", "Something else.\n");
    assert_eq!(t.texts("bob", &about("Ada Moss")), [""; 0]);
    assert_eq!(t.texts("bob", &asks("Who founded Acme-Example?")), [""; 0]);
    assert_eq!(t.texts("local", &Recall { include_expired: true, ..all() }), [""; 0]);
}

#[test]
fn a_question_kept_to_one_source_hears_of_no_other() {
    let t = Test::new("only");
    t.remember("olga", "The office is open.", team());
    t.remember("alice", "The office is loud.", json!({}));
    t.remember("bob", "The office is cold.", json!({}));
    let only = |s: &[&str]| s.iter().map(|s| (*s).to_owned()).collect::<BTreeSet<String>>();
    let texts = |who: &str, sources: &[&str]| -> Vec<String> {
        let brain = t.brain();
        let told = brain.recall(|| caller(brain, who).only(&only(sources)), &asks("the office")).unwrap().1;
        told.facts.into_iter().map(|f| f.fact).collect()
    };
    assert_eq!(texts("local", &["alice"]), ["The office is loud."]);
    assert_eq!(texts("local", &["alice", "bob"]).len(), 2);
    assert_eq!(texts("alice", &["alice"]), ["The office is loud."]);
    assert_eq!(texts("alice", &["team"]), ["The office is open."]);
    assert_eq!(texts("nobody", &["team"]), ["The office is open."]);
    for (who, source) in [("alice", "bob"), ("nobody", "alice"), ("stranger", "team"), ("local", "elsewhere")] {
        assert_eq!(texts(who, &[source]), [""; 0], "{who} {source}");
    }

    let said = |who: &str, source: &str| match t.brain().check_only(&caller(t.brain(), who), &only(&[source])) {
        Ok(()) => "fine".into(),
        Err(Error::Refused(why)) => why.replace(source, "X"),
        Err(e) => panic!("{e}"),
    };
    let refused = said("alice", "elsewhere");
    assert!(refused.starts_with("unknown_source: "));
    for (who, source, is_fine) in [("alice", "bob", false), ("alice", "alice", true), ("alice", "team", true), ("nobody", "alice", false), ("nobody", "team", true), ("local", "bob", true), ("local", "elsewhere", false)] {
        assert_eq!(said(who, source), if is_fine { "fine" } else { &refused }, "{who} {source}");
    }
    t.source("bob", &["bob"], true);
    assert_eq!((said("local", "bob"), said("bob", "bob")), (refused.clone(), refused));
}

#[test]
fn what_was_forgotten_before_the_question_is_in_no_answer() {
    let t = Test::new("meanwhile");
    t.remember("olga", "The kettle is always on.", team());
    let done = AtomicBool::new(false);
    std::thread::scope(|threads| {
        for who in ["bob", "local", "nobody"] {
            let (t, done) = (&t, &done);
            threads.spawn(move || {
                while !done.load(SeqCst) {
                    for ask in [all(), asks("the kettle is always on")] {
                        let r = t.brain().recall(|| caller(t.brain(), who), &ask);
                        // Several changes within one question can end it, and nothing else.
                        match r {
                            Ok((_, told)) => assert!(told.facts.iter().any(|f| f.fact == "The kettle is always on."), "{who}: {told:?}"),
                            Err(Error::Refused(why)) => assert!(why.starts_with("changed_meanwhile"), "{why}"),
                            Err(e) => panic!("{e}"),
                        }
                    }
                }
            });
        }
        for n in 0..60 {
            let fact = format!("Cup {n} is on the shelf.");
            let id = t.remember("olga", &fact, team());
            assert!(t.texts("bob", &all()).contains(&fact));
            t.ok("olga", "forget", &json!({ "id": id }));
            assert!(!t.texts("bob", &all()).contains(&fact));
            assert!(!t.texts("bob", &asks(&fact)).contains(&fact));
        }
        done.store(true, SeqCst);
    });
}
