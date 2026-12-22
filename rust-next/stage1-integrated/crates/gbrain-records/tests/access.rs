//! Who may read what, held to the shipped code. `tests/data/access-cases.json` holds random brains changed step by step, and after each step
//! the pages and older versions each caller could read, as `remoteCallerAccess` and `privatePagesFilterForCaller` answered in PGLite.
//! `access-cases.ts` writes it; none of the expected answers come from this crate.

use common::Random;
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Snapshot, Store};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

mod common;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("records-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}
fn open(d: &Path) -> Engine {
    Engine::with(
        d,
        Store::open(d, 16 << 20).unwrap(),
        gbrain_wal::WalConfig {
            segment_bytes: 1 << 20,
            ..Default::default()
        },
    )
    .unwrap()
}

#[derive(Deserialize)]
struct File {
    brains: Vec<Brain>,
}
#[derive(Deserialize)]
struct Brain {
    callers: Vec<Asker>,
    ops: Vec<Value>,
}
#[derive(Deserialize)]
#[serde(default)]
#[derive(Default)]
struct Asker {
    name: String,
    member: Option<String>,
    acting_for: Option<Vec<String>>,
    attested: bool,
    writing: bool,
    private_sources: BTreeSet<String>,
}
#[derive(Clone, Deserialize)]
struct Seen {
    pages: BTreeSet<u64>,
    versions: BTreeSet<u64>,
}
type Answers = BTreeMap<String, Option<Seen>>;
/// A snapshot, the pages each caller could read when it was taken, and the step it was taken after.
type Old<'a> = (Snapshot<'a>, BTreeSet<(&'a str, u64)>, usize);

fn change(op: &Value, pages: &BTreeMap<u64, u64>, n: usize) -> Change {
    let s = |k: &str| op[k].as_str().unwrap().to_owned();
    let list = |k: &str| -> Vec<String> { serde_json::from_value(op[k].clone()).unwrap() };
    let b = |k: &str| op[k].as_bool().unwrap();
    match op["op"].as_str().unwrap() {
        "put" => Change::PutPage {
            page: Page {
                source: s("source"),
                slug: s("slug"),
                kind: s("type"),
                frontmatter: op["frontmatter"].clone(),
                content_hash: format!("{n}"),
                ..Page::default()
            },
            body: Body {
                truth: format!("{n}"),
                timeline: String::new(),
            },
            chunks: vec![Chunk {
                text: format!("{n}"),
                ..Chunk::default()
            }],
            links: list("inputs")
                .into_iter()
                .map(|to| {
                    (
                        to,
                        Link {
                            kind: "synthesized_from".into(),
                            source: "concept-provenance".into(),
                            ..Link::default()
                        },
                    )
                })
                .collect(),
            entries: vec![],
            expected_revision: None,
            at: "t".into(),
        },
        "fields" => Change::SetFields {
            source: s("source"),
            slug: s("slug"),
            fields: op["fields"].as_object().unwrap().clone(),
        },
        "rename" => Change::Rename {
            source: s("source"),
            from: s("from"),
            to: s("to"),
        },
        "delete" => Change::DeletePage {
            source: s("source"),
            slug: s("slug"),
            at: "t".into(),
        },
        "restore" => Change::RestorePage {
            page: pages[&op["key"].as_u64().unwrap()],
        },
        "alias" => Change::AddAlias {
            source: s("source"),
            slug: s("slug"),
            alias: s("alias"),
        },
        "rule" => Change::PutRule(Rule {
            id: s("id"),
            source: s("source"),
            prefix: s("prefix"),
            readable_by: list("readable_by"),
            raw_only: b("raw_only"),
        }),
        "drop_rule" => Change::DropRule {
            source: s("source"),
            id: s("id"),
        },
        "member" => Change::PutMember(Member {
            id: s("id"),
            groups: list("groups"),
            disabled: b("disabled"),
            labelled_only: b("labelled_only"),
            audience: b("audience"),
            ..Member::default()
        }),
        "source" => Change::PutSource(Source {
            id: s("id"),
            owner_only: b("owner_only"),
            closed: list("closed"),
        }),
        "settings" => Change::PutSettings(Settings {
            owner: s("owner"),
            owner_reads_restricted: b("owner_reads_restricted"),
            members_read_lineage: b("members_read_lineage"),
            private_pages_open: b("private_pages_open"),
            ignore_aliases: b("ignore_aliases"),
        }),
        other => panic!("{other}"),
    }
}

/// What says where a page came from. An older version is compared as long as the page says the same as the version did; purge_record.rs covers the others.
const ORIGIN_FIELDS: [&str; 5] = [
    "source_slug",
    "event",
    "captured_via",
    "derived_from",
    "synthesized_by",
];

/// Every answer three ways: a direct read, the set search ranks within, and reads through snapshots as old as three changes.
#[test]
fn every_caller_reads_what_the_shipped_code_lets_it_read() {
    let path = std::env::var("CASES").unwrap_or_else(|_| {
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data/access-cases.json").into()
    });
    let file: File = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let r = &mut Random::new(5);
    let (mut answers, mut old_answers, mut versions, mut compared, mut readable, mut restarts) =
        (0_u64, 0_u64, 0_u64, 0_u64, 0_u64, 0);
    for (b, brain) in file.brains.iter().enumerate() {
        let d = dir(&format!("shipped-{b}"));
        let mut e = open(&d);
        let callers: Vec<(&str, Caller)> = brain
            .callers
            .iter()
            .map(|c| {
                (
                    c.name.as_str(),
                    Caller {
                        member: c.member.clone(),
                        acting_for: c.acting_for.clone(),
                        attested: c.attested,
                        writing: c.writing,
                        private_sources: c.private_sources.clone(),
                        ..Caller::default()
                    },
                )
            })
            .collect();
        let mut pages = BTreeMap::<u64, u64>::new();
        let mut at = 0;
        while at < brain.ops.len() {
            {
                let mut olds: Vec<Old> = Vec::new();
                for _ in 0..1 + r.below(8) {
                    let Some(op) = brain.ops.get(at) else { break };
                    let done = e
                        .commit(&change(op, &pages, at), None)
                        .unwrap_or_else(|x| panic!("brain {b} step {at} {op}: {x:?}"));
                    if op["op"] == "put" {
                        pages.insert(op["key"].as_u64().unwrap(), done["page"].as_u64().unwrap());
                    }
                    if r.below(4) == 0 {
                        e.checkpoint().unwrap();
                    }
                    at += 1;
                    if op["readable"].is_null() {
                        continue;
                    }
                    let mut open = BTreeSet::new();
                    let want: Answers = serde_json::from_value(op["readable"].clone()).unwrap();
                    let view = e.store.snapshot().unwrap();
                    for (name, caller) in &callers {
                        let want = &want[*name];
                        let set = e.store.newest().readable(caller).unwrap();
                        for (key, page) in &pages {
                            let may = want.as_ref().is_some_and(|w| w.pages.contains(key));
                            if may {
                                open.insert((*name, *key));
                            }
                            let shown = || {
                                format!(
                                    "brain {b} after step {} {}: {name} and page {key} {:?}",
                                    at - 1,
                                    {
                                        let mut o = op.clone();
                                        o["readable"] = Value::Null;
                                        o
                                    },
                                    e.store
                                        .snapshot()
                                        .unwrap()
                                        .unchecked()
                                        .get::<Page>(*page, 0)
                                        .unwrap()
                                )
                            };
                            assert_eq!(
                                view.read_page(caller, *page).unwrap().is_some(),
                                may,
                                "direct read, {}",
                                shown()
                            );
                            assert_eq!(
                                view.read_body(caller, *page).unwrap().is_some(),
                                may,
                                "its text, {}",
                                shown()
                            );
                            assert_eq!(
                                view.read_chunks(caller, *page).unwrap().len(),
                                usize::from(may),
                                "its chunks, {}",
                                shown()
                            );
                            assert_eq!(set.contains(*page as u32), may, "search, {}", shown());
                            for (old, was, then) in &olds {
                                old_answers += 1;
                                let was = was.contains(&(*name, *key));
                                assert_eq!(
                                    old.read_page(caller, *page).unwrap().is_some(),
                                    was && may,
                                    "older snapshot from step {then}, {}",
                                    shown()
                                );
                            }
                            let own: BTreeSet<u64> = view
                                .read_versions(caller, *page)
                                .unwrap()
                                .iter()
                                .map(|(n, v)| {
                                    assert!(
                                        v.made_from.is_none(),
                                        "a caller is never told the numbers of other pages"
                                    );
                                    n - 1
                                })
                                .collect();
                            let theirs: BTreeSet<u64> = view
                                .unchecked()
                                .children::<Version>(*page)
                                .unwrap()
                                .iter()
                                .map(|v| v.0 - 1)
                                .filter(|v| {
                                    may && want.as_ref().is_some_and(|w| w.versions.contains(v))
                                })
                                .collect();
                            let now = view.unchecked().get::<Page>(*page, 0).unwrap().unwrap();
                            let linked: BTreeSet<u64> = view
                                .unchecked()
                                .children::<Link>(*page)
                                .unwrap()
                                .into_iter()
                                .filter(|(_, l)| l.is_input())
                                .map(|(_, l)| l.to)
                                .collect();
                            let same: BTreeSet<u64> = view
                                .unchecked()
                                .children::<Version>(*page)
                                .unwrap()
                                .into_iter()
                                .filter(|(_, v)| {
                                    v.kind == now.kind
                                        && ORIGIN_FIELDS
                                            .iter()
                                            .all(|f| v.frontmatter.get(f) == now.frontmatter.get(f))
                                        && v.made_from
                                            .iter()
                                            .flatten()
                                            .filter(|(name, _)| name.is_none())
                                            .map(|(_, p)| *p)
                                            .collect::<BTreeSet<_>>()
                                            == linked
                                })
                                .map(|v| v.0 - 1)
                                .collect();
                            assert!(own.is_subset(&theirs), "versions, {}", shown());
                            assert_eq!(
                                own.intersection(&same).collect::<Vec<_>>(),
                                theirs.intersection(&same).collect::<Vec<_>>(),
                                "versions, {}",
                                shown()
                            );
                            compared += theirs.intersection(&same).count() as u64;
                            answers += 1;
                            readable += u64::from(may);
                            versions += own.len() as u64;
                        }
                        assert_eq!(
                            set.len(),
                            open.iter().filter(|o| o.0 == *name).count() as u64
                        );
                    }
                    if olds.len() == 3 {
                        olds.remove(0);
                    }
                    olds.push((e.store.snapshot().unwrap(), open, at - 1));
                }
            }
            if r.below(3) == 0 {
                drop(e);
                e = open(&d);
                restarts += 1;
            }
        }
        drop(e);
        std::fs::remove_dir_all(&d).unwrap();
    }
    println!(
        "{} brains, {answers} answers, {readable} readable, {versions} older versions readable, {compared} of them compared, {old_answers} through older snapshots, {restarts} restarts",
        file.brains.len()
    );
    assert!(readable > 1000 && readable < answers / 2 && compared > 100);
}

fn page(slug: &str, kind: &str, frontmatter: Value, inputs: &[&str]) -> Change {
    change(
        &serde_json::json!({ "op": "put", "source": "s", "slug": slug, "type": kind, "frontmatter": frontmatter, "inputs": inputs }),
        &BTreeMap::new(),
        slug.len(),
    )
}
fn member(id: &str) -> Change {
    Change::PutMember(Member {
        id: id.into(),
        ..Member::default()
    })
}
fn rule(id: &str, prefix: &str, readers: &[&str]) -> Change {
    Change::PutRule(Rule {
        id: id.into(),
        source: "s".into(),
        prefix: prefix.into(),
        readable_by: readers.iter().map(|r| r.to_string()).collect(),
        raw_only: false,
    })
}
/// Who of the three reads the page, asked before a checkpoint, after it and after a restart.
fn who_reads(d: &Path, changes: &[Change], slug: &str) -> Vec<&'static str> {
    let ask = |e: &Engine| -> Vec<&'static str> {
        let v = e.store.snapshot().unwrap();
        let p = v.unchecked().page_at("s", slug).unwrap().unwrap();
        ["alice", "bob", "nobody"]
            .into_iter()
            .filter(|w| {
                let caller = if *w == "nobody" {
                    Caller::default()
                } else {
                    Caller::member(w)
                };
                let may = v.read_page(&caller, p).unwrap().is_some();
                assert_eq!(
                    e.store
                        .newest()
                        .readable(&caller)
                        .unwrap()
                        .contains(p as u32),
                    may
                );
                may
            })
            .collect()
    };
    let e = open(d);
    for c in [member("alice"), member("bob")].iter().chain(changes) {
        e.commit(c, None).unwrap();
    }
    let first = ask(&e);
    e.checkpoint().unwrap();
    assert_eq!(ask(&e), first);
    drop(e);
    assert_eq!(ask(&open(d)), first);
    first
}

/// Also when another page takes the old name. It opens once its origin is open.
#[test]
fn a_page_made_from_a_private_page_stays_closed_when_that_page_is_renamed() {
    let set = |slug: &str, v: &str| Change::SetFields {
        source: "s".into(),
        slug: slug.into(),
        fields: [("visibility".to_owned(), v.into())].into_iter().collect(),
    };
    let rename = |from: &str, to: &str| Change::Rename {
        source: "s".into(),
        from: from.into(),
        to: to.into(),
    };
    let mut changes = vec![
        page(
            "secret",
            "note",
            serde_json::json!({ "visibility": "private" }),
            &[],
        ),
        page(
            "summary",
            "note",
            serde_json::json!({ "derived_from": ["secret.md"] }),
            &[],
        ),
    ];
    for (i, next) in [
        None,
        Some(rename("secret", "moved")),
        Some(rename("moved", "again")),
        Some(page("secret", "note", serde_json::json!({}), &[])),
    ]
    .into_iter()
    .enumerate()
    {
        changes.extend(next);
        assert!(
            who_reads(&dir(&format!("renamed-{i}")), &changes, "summary").is_empty(),
            "after {i} further changes"
        );
    }
    changes.push(set("again", "world"));
    assert_eq!(
        who_reads(&dir("renamed-open"), &changes, "summary"),
        ["alice", "bob", "nobody"]
    );
    // A snapshot from before it was opened still finds the origin by its old name.
    let e = open(&dir("renamed-snapshot"));
    let last = changes.pop().unwrap();
    for c in [member("bob")].iter().chain(&changes) {
        e.commit(c, None).unwrap();
    }
    let (old, bob) = (e.store.snapshot().unwrap(), Caller::member("bob"));
    let summary = old.unchecked().page_at("s", "summary").unwrap().unwrap();
    e.commit(&last, None).unwrap();
    assert!(
        e.store
            .snapshot()
            .unwrap()
            .read_page(&bob, summary)
            .unwrap()
            .is_some()
            && old.read_page(&bob, summary).unwrap().is_none()
    );
}
#[test]
fn a_folder_kept_for_one_member_closes_the_open_pages_in_it() {
    assert_eq!(
        who_reads(
            &dir("folder"),
            &[
                page("hr/plan", "note", serde_json::json!({}), &[]),
                rule("r1", "hr/", &["alice"])
            ],
            "hr/plan"
        ),
        ["alice"]
    );
}
#[test]
fn a_rule_naming_somebody_opens_nothing_kept_for_somebody_else() {
    let kept = page(
        "team/a",
        "note",
        serde_json::json!({ "readable_by": ["alice"] }),
        &[],
    );
    assert!(
        who_reads(
            &dir("no-grant"),
            &[kept.clone(), rule("r1", "team/", &["bob"])],
            "team/a"
        )
        .is_empty()
    );
    assert_eq!(
        who_reads(
            &dir("both"),
            &[kept, rule("r1", "team/", &["bob", "alice"])],
            "team/a"
        ),
        ["alice"]
    );
    // Two rules over one page both have to allow it.
    assert_eq!(
        who_reads(
            &dir("nested"),
            &[
                page("team/deep/a", "note", serde_json::json!({}), &[]),
                rule("r1", "team/", &["bob", "alice"]),
                rule("r2", "team/deep/", &["bob"])
            ],
            "team/deep/a"
        ),
        ["bob"]
    );
}
#[test]
fn a_rule_without_a_slash_covers_that_one_page() {
    let changes = [
        page("team", "note", serde_json::json!({}), &[]),
        page("team/a", "note", serde_json::json!({}), &[]),
        rule("r1", "team", &["alice"]),
    ];
    assert_eq!(who_reads(&dir("one-page"), &changes, "team"), ["alice"]);
    assert_eq!(
        who_reads(&dir("not-below"), &changes, "team/a"),
        ["alice", "bob", "nobody"]
    );
}
#[test]
fn an_empty_or_malformed_reader_list_is_read_by_nobody() {
    for (i, list) in [
        serde_json::json!([]),
        serde_json::json!(""),
        Value::Null,
        serde_json::json!(7),
        serde_json::json!(["alice", "not valid"]),
        serde_json::json!(["alice", 3]),
        serde_json::json!({ "member": "alice" }),
    ]
    .into_iter()
    .enumerate()
    {
        assert!(
            who_reads(
                &dir(&format!("list-{i}")),
                &[page(
                    "p",
                    "note",
                    serde_json::json!({ "readable_by": list }),
                    &[]
                )],
                "p"
            )
            .is_empty(),
            "{list}"
        );
    }
    assert!(
        who_reads(
            &dir("empty-rule"),
            &[
                page("hr/p", "note", serde_json::json!({}), &[]),
                rule("r1", "hr/", &[])
            ],
            "hr/p"
        )
        .is_empty()
    );
    assert!(
        who_reads(
            &dir("bad-rule"),
            &[
                page("hr/p", "note", serde_json::json!({}), &[]),
                rule("r1", "hr/", &["alice", "not valid"])
            ],
            "hr/p"
        )
        .is_empty()
    );
}

/// What was made from a private or restricted page is closed because of that page, so purging it must not open them.
#[test]
fn purging_a_page_opens_nothing_that_was_made_from_it() {
    let world = |more: Value| {
        let mut f = serde_json::json!({ "visibility": "world" });
        f.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        f
    };
    for (i, (front, access)) in [
        (serde_json::json!({ "visibility": "private" }), None),
        (serde_json::json!({ "readable_by": ["alice"] }), None),
        (
            serde_json::json!({}),
            Some(rule("r1", "meetings/", &["alice"])),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let mut changes = vec![
            page("meetings/m", "meeting", front, &[]),
            page(
                "atom",
                "atom",
                world(serde_json::json!({ "source_slug": "meetings/m" })),
                &[],
            ),
            page(
                "concept",
                "concept",
                world(serde_json::json!({ "synthesized_by": "cycle" })),
                &["atom"],
            ),
            page(
                "summary",
                "note",
                serde_json::json!({ "derived_from": "meetings/m.md" }),
                &[],
            ),
        ];
        changes.extend(access);
        // The meeting is renamed first, so only its old name leads to it.
        changes.push(Change::Rename {
            source: "s".into(),
            from: "meetings/m".into(),
            to: "meetings/moved".into(),
        });
        for purged in [false, true] {
            if purged {
                changes.push(Change::PurgePage { page: 1 });
            }
            for slug in ["atom", "concept", "summary"] {
                assert!(
                    who_reads(&dir(&format!("made-{i}-{slug}-{purged}")), &changes, slug)
                        .is_empty(),
                    "case {i} {slug} purged {purged}"
                );
            }
        }
    }
}

/// Whoever could read what was made from a page before it was purged can afterwards, and nobody else: with and without a caller's lineage counting,
/// through two steps, with a wider list of its own, and when the page is saved again as it was.
#[test]
fn purging_a_page_changes_no_reader_of_what_was_made_from_it() {
    let origins = [
        serde_json::json!({ "readable_by": ["alice"] }),
        serde_json::json!({ "readable_by": ["alice"], "visibility": "world" }),
        serde_json::json!({ "visibility": "private" }),
        serde_json::json!({}),
    ];
    let own = [
        serde_json::json!({ "visibility": "world" }),
        serde_json::json!({ "visibility": "world", "readable_by": ["alice", "bob"] }),
        serde_json::json!({ "visibility": "world", "readable_by": ["bob"] }),
    ];
    let with = |front: &Value, more: Value| {
        let mut f = front.clone();
        f.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        f
    };
    let mut read = 0;
    for n in (0..48).chain(64..112) {
        let (settings, origin, own, ruled) = (
            (n & 1 > 0, n & 2 > 0),
            &origins[n / 4 % 4],
            &own[n / 16 % 3],
            n & 64 > 0,
        );
        let settings = Change::PutSettings(Settings {
            private_pages_open: settings.0,
            members_read_lineage: settings.1,
            ..Settings::default()
        });
        let made = || {
            vec![
                page(
                    "atom",
                    "atom",
                    with(own, serde_json::json!({ "source_slug": "in/mm" })),
                    &[],
                ),
                page(
                    "note",
                    "note",
                    with(own, serde_json::json!({ "derived_from": "in/mm" })),
                    &[],
                ),
                page(
                    "concept",
                    "concept",
                    serde_json::json!({ "visibility": "world", "synthesized_by": "cycle" }),
                    &["atom"],
                ),
            ]
        };
        let mut changes = vec![settings, page("in/mm", "note", origin.clone(), &[])];
        changes.extend(made());
        if ruled {
            changes.push(rule("r1", "in/", &["alice"]));
        }
        let ask = |changes: &[Change], what: &str| {
            ["atom", "note", "concept"]
                .map(|slug| who_reads(&dir(&format!("lineage-{what}-{slug}")), changes, slug))
        };
        let before = ask(&changes, "before");
        read += before.iter().map(Vec::len).sum::<usize>();
        // The middle one first: what it was made from has to count for the concept all the same.
        let mut atom_first = changes.clone();
        atom_first.push(Change::PurgePage { page: 2 });
        assert_eq!(
            who_reads(&dir("lineage-atom"), &atom_first, "concept"),
            before[2],
            "{changes:?}"
        );
        changes.push(Change::PurgePage { page: 1 });
        assert_eq!(ask(&changes, "purged"), before, "{changes:?}");
        changes.extend(made());
        assert_eq!(ask(&changes, "again"), before, "{changes:?}");
    }
    assert!(read > 50, "control: {read} could be read");
}

/// Saving a synthesized page again, unchanged, while what it was made from is deleted, renamed or replaced under the same name.
#[test]
fn saving_a_page_again_forgets_nothing_it_was_made_from() {
    let concept = || {
        page(
            "concept",
            "concept",
            serde_json::json!({ "visibility": "world", "synthesized_by": "cycle" }),
            &["m"],
        )
    };
    let gone = || Change::DeletePage {
        source: "s".into(),
        slug: "m".into(),
        at: String::new(),
    };
    let made = || {
        vec![
            page(
                "m",
                "note",
                serde_json::json!({ "readable_by": ["alice"] }),
                &[],
            ),
            concept(),
        ]
    };
    let cases = [
        vec![gone()],
        vec![
            gone(),
            page(
                "m",
                "note",
                serde_json::json!({ "visibility": "world" }),
                &[],
            ),
        ],
        vec![Change::Rename {
            source: "s".into(),
            from: "m".into(),
            to: "moved".into(),
        }],
    ];
    for (i, case) in cases.into_iter().enumerate() {
        let changes: Vec<_> = made().into_iter().chain(case).chain([concept()]).collect();
        assert!(
            who_reads(&dir(&format!("again-{i}")), &changes, "concept").is_empty(),
            "case {i}"
        );
    }
    // The control: made from an open page, everybody reads it.
    assert_eq!(
        who_reads(
            &dir("again-open"),
            &[
                page(
                    "m",
                    "note",
                    serde_json::json!({ "visibility": "world" }),
                    &[]
                ),
                concept(),
                gone(),
                concept()
            ],
            "concept"
        ),
        ["alice", "bob", "nobody"]
    );
    let d = dir("again-purged");
    let e = open(&d);
    for c in made() {
        e.commit(&c, None).unwrap();
    }
    e.commit(&Change::PurgePage { page: 1 }, None).unwrap();
    e.commit(&concept(), None).unwrap();
    assert!(
        !e.store
            .newest()
            .readable(&Caller::member("bob"))
            .unwrap()
            .contains(2),
        "it is still made from the purged page"
    );
    // To a page that was not made from it, a purged page is no different from one that never was.
    let other = |from: &str| {
        format!(
            "{:?}",
            e.commit(
                &page(
                    "other",
                    "concept",
                    serde_json::json!({ "visibility": "world", "synthesized_by": "cycle" }),
                    &[from]
                ),
                None
            )
            .unwrap_err()
        )
    };
    assert_eq!(other("m"), other("never").replace("never", "m"));
}

/// An importer may not know what an older version was made from. If the version says it was made from something, nobody else than the local command line reads it.
#[test]
fn a_version_put_in_without_its_origins_is_closed() {
    let d = dir("imported-version");
    let e = open(&d);
    let c = e
        .commit(
            &page(
                "c",
                "note",
                serde_json::json!({ "visibility": "world" }),
                &[],
            ),
            None,
        )
        .unwrap()["page"]
        .as_u64()
        .unwrap();
    let versions = [
        ("note", serde_json::json!({ "visibility": "world" }), true),
        (
            "note",
            serde_json::json!({ "visibility": "world", "derived_from": "m" }),
            false,
        ),
        ("atom", serde_json::json!({ "visibility": "world" }), false),
        (
            "question",
            serde_json::json!({ "visibility": "world" }),
            false,
        ),
        // Whoever wrote it, a concept made from a page of an owner-only source is the owner's.
        (
            "concept",
            serde_json::json!({ "visibility": "world" }),
            false,
        ),
    ];
    e.store
        .write(redb::Durability::Immediate, |w| {
            for (i, (kind, front, _)) in versions.iter().enumerate() {
                w.put(
                    c,
                    i as u64 + 1,
                    &Version {
                        kind: (*kind).into(),
                        frontmatter: front.clone(),
                        ..Version::default()
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
    let read = |who: &Caller| {
        e.store
            .snapshot()
            .unwrap()
            .read_versions(who, c)
            .unwrap()
            .iter()
            .map(|v| v.0)
            .collect::<Vec<_>>()
    };
    assert_eq!(read(&Caller::default()), [1]);
    assert_eq!(read(&Caller::local()), [1, 2, 3, 4, 5]);
    std::fs::remove_dir_all(&d).unwrap();
}
