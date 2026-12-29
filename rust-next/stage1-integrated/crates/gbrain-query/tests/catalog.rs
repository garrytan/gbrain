//! The list of the pages somebody may read, in a brain that follows repositories.

mod team;

use gbrain_query::catalog::{Listing, News};
use gbrain_query::links::{Ask, Told};
use gbrain_query::lookup::{After, Sort};
use serde_json::{Value, json};
use team::{Test, caller};

impl Test {
    fn listed(&self, who: &str, ask: &Listing) -> Told {
        let brain = self.brain();
        brain.links(|| caller(brain, who), &Ask::Pages(ask.clone())).unwrap().1
    }
    fn list(&self, who: &str, ask: &Listing) -> Vec<String> {
        self.listed(who, ask).rows.iter().map(|r| r["slug"].as_str().unwrap().into()).collect()
    }
    /// All of it, a few at a time, each part from where the last one ended.
    fn walk(&self, who: &str, ask: &Listing) -> Vec<String> {
        let (mut all, mut ask) = (Vec::new(), Listing { limit: 2, ..ask.clone() });
        loop {
            let rows = self.listed(who, &ask).rows;
            let Some(last) = rows.last() else { return all };
            let of = |field: &str| last[field].as_str().unwrap().to_owned();
            if ask.sort == Sort::UpdatedAsc {
                ask.after = Some(After { at: at(&of("updated_at")), slug: Some(of("slug")), source: Some(of("source_id")) });
            } else {
                ask.offset += 2;
            }
            all.extend(rows.iter().map(|r| format!("{} {}", r["source_id"].as_str().unwrap(), r["slug"].as_str().unwrap())));
        }
    }
}
/// The test's commits are in 2026, on the days that it says.
fn at(text: &str) -> i64 {
    let day = gbrain_steps::day::Day::parse(text).unwrap();
    let of = |n: usize| text[n..n + 2].parse::<i64>().unwrap();
    (i64::from(day.0) * 86_400 + of(11) * 3600 + of(14) * 60 + of(17)) * 1_000_000
}
fn whole() -> Listing {
    Listing { limit: 100, ..Listing::default() }
}
fn commit(t: &Test, source: &str, when: &str, files: &[(&str, &str)]) {
    for (slug, text) in files {
        let file = t.dir.join(source).join(format!("{slug}.md"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }
    t.git(source, &["add", "-A"]);
    let mut c = std::process::Command::new("git");
    c.current_dir(t.dir.join(source)).env("GIT_COMMITTER_DATE", when).env("GIT_CONFIG_GLOBAL", "/dev/null");
    c.args(["-c", "user.name=person", "-c", "user.email=person@example.com", "commit", "-qm", "x"]);
    assert!(c.status().unwrap().success());
}

#[test]
fn pages_are_listed_by_when_they_changed_and_only_those_he_may_read() {
    let page = |kind: &str, more: &str| format!("---\ntype: {kind}\n{more}---\nText.\n");
    let t = Test::after("catalog", |t| {
        commit(t, "team", "2026-01-01T10:00:00Z", &[
            ("deals/acme-example", &page("deal", "stage: seed\ntags: [hot, europe]\nyear: 2024\n")),
            ("deals/widget-co", &page("deal", "stage: [a, b]\ntags: [europe]\n")),
            ("people/alice-example", &page("person", "")),
        ]);
        commit(t, "team", "2026-01-02T10:00:00Z", &[("people/bob-example", &page("person", "tags: [hot]\n")), ("people/secret", &page("spy", "visibility: private\n"))]);
        commit(t, "team", "2026-01-03T10:00:00Z", &[("deals/acme-example", &page("deal", "stage: series a\ntags: [hot, europe]\nyear: 2024\n"))]);
        commit(t, "alice", "2026-01-02T10:00:00Z", &[("people/bob-example", &page("person", "")), ("notes/own", &page("note", ""))]);
    });

    let bobs = ["deals/acme-example", "people/bob-example", "people/alice-example", "deals/widget-co"];
    assert_eq!(t.list("bob", &whole()), bobs);
    assert_eq!(t.list("nobody", &whole()), bobs);
    assert_eq!(t.list("olga", &whole()).iter().filter(|s| *s == "people/secret").count(), 1);
    assert_eq!(t.list("alice", &whole()), ["deals/acme-example", "people/bob-example", "people/bob-example", "notes/own", "people/alice-example", "deals/widget-co"]);
    let row = &t.listed("bob", &Listing { limit: 1, ..whole() }).rows[0];
    assert_eq!(*row, json!({ "slug": "deals/acme-example", "source_id": "team", "type": "deal", "title": "Acme Example", "trust_tier": "operator_curated", "updated_at": "2026-01-03T10:00:00Z" }));

    let by = |sort: Sort| t.list("bob", &Listing { sort, ..whole() });
    assert_eq!(by(Sort::UpdatedAsc), ["deals/widget-co", "people/alice-example", "people/bob-example", "deals/acme-example"]);
    assert_eq!(by(Sort::CreatedDesc), ["people/bob-example", "people/alice-example", "deals/widget-co", "deals/acme-example"]);
    assert_eq!(by(Sort::Slug), ["deals/acme-example", "deals/widget-co", "people/alice-example", "people/bob-example"]);

    // Everything once, however it is asked for.
    for sort in [Sort::UpdatedDesc, Sort::UpdatedAsc, Sort::CreatedDesc, Sort::Slug] {
        for tag in [None, Some("europe".to_owned())] {
            let ask = Listing { sort, tag, ..whole() };
            let all: Vec<String> = t.listed("alice", &ask).rows.iter().map(|r| format!("{} {}", r["source_id"].as_str().unwrap(), r["slug"].as_str().unwrap())).collect();
            assert_eq!(t.walk("alice", &ask), all, "{sort:?}");
        }
    }
    let after = |at_: &str, slug: Option<&str>| t.list("bob", &Listing { after: Some(After { at: at(at_), slug: slug.map(String::from), source: None }), sort: Sort::UpdatedAsc, ..whole() });
    assert_eq!(after("2026-01-01T10:00:00Z", None), ["people/bob-example", "deals/acme-example"]);
    assert_eq!(after("2026-01-01T10:00:00Z", Some("deals/widget-co")), ["people/alice-example", "people/bob-example", "deals/acme-example"]);

    let field = |name: &str, any: Value| Listing { fields: [(name.to_owned(), any.as_array().unwrap().clone())].into(), ..whole() };
    assert_eq!(t.list("bob", &field("stage", json!(["b", "series a"]))), ["deals/acme-example", "deals/widget-co"]);
    assert_eq!(t.list("bob", &field("year", json!(["2024", 2024.0]))), ["deals/acme-example"]);
    assert_eq!(t.list("bob", &field("stage", json!(["seed"]))), [""; 0]);
    assert_eq!(t.list("bob", &Listing { prefixes: vec!["people/".into()], ..whole() }), ["people/bob-example", "people/alice-example"]);
    assert_eq!(t.list("bob", &Listing { kind: Some("deal".into()), tag: Some("hot".into()), ..whole() }), ["deals/acme-example"]);
    // Which types there are is only told of pages that he can read.
    let told = t.listed("bob", &Listing { kind: Some("spy".into()), ..whole() });
    assert_eq!((told.rows, told.types), (vec![], Some(vec![("deal".into(), 2), ("person".into(), 2)])));
    assert_eq!(t.list("olga", &Listing { kind: Some("spy".into()), ..whole() }), ["people/secret"]);
}

#[test]
fn what_is_new_comes_once_and_only_to_those_who_may_read_it() {
    let page = |more: &str| format!("---\ntype: note\n{more}---\nText.\n");
    let t = Test::after("news", |t| {
        commit(t, "team", "2026-01-01T10:00:00Z", &[("notes/one", &page(""))]);
        commit(t, "team", "2026-01-02T10:00:00Z", &[("notes/two", &page("")), ("notes/secret", &page("visibility: private\n"))]);
    });
    let told = |who: &str, n: &News| {
        let brain = t.brain();
        brain.links(|| caller(brain, who), &Ask::News(n.clone())).unwrap().1
    };
    // Everything, two at a time, each part from where the last one ended.
    let walk = |who: &str, since: i64| {
        let (mut pages, mut facts) = (Vec::new(), Vec::new());
        let mut n = News { pages: After { at: since * 1_000_000, ..After::default() }, facts: (since, None), limit: 2 };
        loop {
            let now = told(who, &n);
            if now.rows.is_empty() && now.facts.is_empty() {
                return (pages, facts);
            }
            if let Some(p) = now.rows.last() {
                let of = |f: &str| p[f].as_str().unwrap().to_owned();
                n.pages = After { at: at(&of("updated_at")), slug: Some(of("slug")), source: Some(of("source_id")) };
            }
            if let Some(f) = now.facts.last() {
                n.facts = (at(f.created_at.as_deref().unwrap()) / 1_000_000, Some(f.fact_id.clone()));
            }
            pages.extend(now.rows.iter().map(|p| p["slug"].as_str().unwrap().to_owned()));
            facts.extend(now.facts.into_iter().map(|f| f.fact));
        }
    };
    let start = at("2026-01-01T00:00:00Z") / 1_000_000;
    assert_eq!(walk("bob", start).0, ["notes/one", "notes/two"]);
    assert_eq!(walk("olga", start).0, ["notes/one", "notes/secret", "notes/two"]);
    assert_eq!(walk("bob", at("2026-01-01T10:00:00Z") / 1_000_000).0, ["notes/two"]);

    let mut said: Vec<String> = (0..5).map(|n| format!("Fact number {n}")).collect();
    let ids: Vec<String> = said.iter().map(|f| t.remember("olga", f, json!({ "source_id": "team" }))).collect();
    t.remember("alice", "Only Alice knows this", json!({}));
    t.remember("olga", "Only the owner knows this", json!({ "source_id": "team", "visibility": "private" }));
    let old = t.remember("olga", "It held last year", json!({ "source_id": "team" }));
    t.remember("olga", "It holds this year", json!({ "source_id": "team", "replaces": old }));
    said.push("It holds this year".into());
    assert_eq!(walk("bob", start).1, said);
    assert_eq!(walk("nobody", start).1, said);
    assert_eq!(walk("alice", start).1.len(), 7);
    assert_eq!(walk("olga", start).1.len(), 8);
    // The owner too can ask for what isn't private only.
    let open = |n: &News| t.brain().links(|| caller(t.brain(), "olga").open(), &Ask::News(n.clone())).unwrap().1;
    let some = open(&News { facts: (start, None), pages: After { at: start * 1_000_000, ..After::default() }, limit: 10 });
    let has = |slug: &str| some.rows.iter().any(|p| p["slug"] == slug);
    assert_eq!((has("notes/one"), has("notes/secret"), some.facts.len()), (true, false, 7));

    // One that is gone, or that he may not read, says nothing: he gets those of its moment again.
    let all = told("bob", &News { facts: (start, None), limit: 10, ..News::default() }).facts;
    let when = at(all[1].created_at.as_deref().unwrap()) / 1_000_000;
    let after = |id: &str| told("bob", &News { facts: (when, Some(id.into())), limit: 10, ..News::default() }).facts;
    let again: Vec<_> = all.iter().filter(|f| at(f.created_at.as_deref().unwrap()) / 1_000_000 >= when).cloned().collect();
    assert!(after(&ids[1]).iter().all(|f| f.fact != said[1]));
    t.ok("olga", "forget", &json!({ "id": ids[1], "reason": "wrong" }));
    for id in [&*ids[1], "00000000-000000", "nothing"] {
        assert!(after(id).len() + 1 == again.len(), "{id}");
    }
}
