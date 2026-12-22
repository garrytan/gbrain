//! What a purge leaves while a page made from the purged one is there: who could read it, and nothing else. One test for each thing asked of it.

use gbrain_records::access::Caller;
use gbrain_records::backup::restore;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::Error;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::Ordering::Relaxed;

#[path = "common/chain.rs"]
mod chain;
use chain::*;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("records-record-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}
fn page(slug: &str, kind: &str, front: Value, inputs: &[&str]) -> Change {
    let links = inputs
        .iter()
        .map(|to| {
            (
                (*to).to_owned(),
                Link {
                    kind: "synthesized_from".into(),
                    source: "concept-provenance".into(),
                    context: format!("made from {to}"),
                    ..Link::default()
                },
            )
        })
        .collect();
    Change::PutPage {
        page: Page {
            source: "s".into(),
            slug: slug.into(),
            kind: kind.into(),
            title: format!("Title of {slug}"),
            frontmatter: front,
            content_hash: format!("hash of {slug} {kind}"),
            ..Page::default()
        },
        body: Body {
            truth: format!("text of {slug}"),
            timeline: String::new(),
        },
        chunks: vec![Chunk {
            text: format!("text of {slug}"),
            ..Chunk::default()
        }],
        links,
        entries: vec![],
        expected_revision: None,
        at: "t".into(),
    }
}
fn by(who: &Caller, change: Change) -> Change {
    Change::By {
        caller: who.clone(),
        change: Box::new(change),
    }
}
fn number(e: &Engine, change: &Change) -> u64 {
    e.commit(change, None).unwrap()["page"].as_u64().unwrap()
}
fn purge(e: &Engine, page: u64) -> Value {
    e.commit(&Change::PurgePage { page }, None).unwrap()
}
fn records(e: &Engine) -> Vec<(u64, Value)> {
    e.store
        .snapshot()
        .unwrap()
        .unchecked()
        .children::<Left>(0)
        .unwrap()
        .into_iter()
        .map(|(id, l)| (id, serde_json::to_value(l).unwrap()))
        .collect()
}
fn sees(e: &Engine, who: &Caller, page: u64) -> bool {
    let may = e
        .store
        .newest()
        .readable(who)
        .unwrap()
        .contains(page as u32);
    assert_eq!(
        e.store
            .snapshot()
            .unwrap()
            .read_page(who, page)
            .unwrap()
            .is_some(),
        may
    );
    may
}

#[test]
fn it_holds_who_could_read_and_opaque_numbers_and_no_content_title_or_path() {
    let e = brain(&dir("holds"));
    let mut fields = json!({ "visibility": "private", "readable_by": ["alice"], "project": "falcon", "tags": ["falcon"], "derived_from": "kept/falcon-origin", "source_slug": "kept/falcon-source" });
    let m = number(
        &e,
        &page("kept/falcon-plan", "falcon-kind", fields.clone(), &[]),
    );
    fields["project"] = "falcon two".into();
    number(&e, &page("kept/falcon-plan", "falcon-kind", fields, &[]));
    e.commit(
        &Change::AddAlias {
            source: "s".into(),
            slug: "kept/falcon-plan".into(),
            alias: "falcon".into(),
        },
        None,
    )
    .unwrap();
    e.commit(
        &Change::Rename {
            source: "s".into(),
            from: "kept/falcon-plan".into(),
            to: "kept/falcon-moved".into(),
        },
        None,
    )
    .unwrap();
    number(
        &e,
        &page(
            "concept",
            "concept",
            json!({ "visibility": "world", "synthesized_by": "cycle" }),
            &["kept/falcon-moved"],
        ),
    );
    assert_eq!(purge(&e, m)["access_record_left"], true);
    let all = records(&e);
    let [(id, record)] = &all[..] else {
        panic!("{all:?}")
    };
    let text = record.to_string();
    println!("{text}");
    assert_eq!(*id, m);
    assert!(!text.contains("falcon") && !text.contains("kept") && text.contains("alice"));
    let known = [
        "live",
        "source",
        "slug",
        "kind",
        "readers",
        "visibility",
        "alias",
        "pinned",
        "owner_only",
        "record",
        "made",
        "taken_from",
        "meeting",
        "declared",
        "name",
        "other_names",
    ];
    let labels = &record["labels"];
    assert!(
        labels
            .as_object()
            .unwrap()
            .keys()
            .all(|k| known.contains(&k.as_str())),
        "a new field has to be looked at here"
    );
    for blank in ["source", "slug", "kind"] {
        assert_eq!(labels[blank], "");
    }
    for rule in labels["record"]["rules"].as_array().unwrap() {
        assert!(
            rule.get("id").is_none()
                && rule.get("prefix").is_none()
                && rule.get("source").is_none()
        );
    }
    // Nor does anything say it on the page that was made from it, apart from what that page says itself.
    let v = e.store.snapshot().unwrap();
    assert!(
        v.unchecked().children::<Link>(m + 1).unwrap().is_empty()
            && v.unchecked().backlinks(m).unwrap().is_empty()
    );
}

/// Everything the store answers about it is what it answers about a purged page that left nothing.
#[test]
fn no_read_search_link_count_or_error_shows_it() {
    let e = brain(&dir("shows"));
    let kept = number(
        &e,
        &page("kept/m", "note", json!({ "readable_by": ["alice"] }), &[]),
    );
    let gone = number(
        &e,
        &page("kept/x", "note", json!({ "readable_by": ["alice"] }), &[]),
    );
    let made = number(
        &e,
        &page(
            "b",
            "note",
            json!({ "derived_from": "kept/m", "visibility": "world" }),
            &[],
        ),
    );
    assert_eq!(
        (
            purge(&e, kept)["access_record_left"].clone(),
            purge(&e, gone)["access_record_left"].clone()
        ),
        (true.into(), false.into())
    );
    assert_eq!(records(&e).len(), 1);
    let about = |id: u64, slug: &str| -> Vec<String> {
        let v = e.store.snapshot().unwrap();
        let mut out = Vec::new();
        for who in callers().into_iter().map(|c| c.1).chain([Caller::local()]) {
            out.push(format!(
                "{:?} {:?} {:?} {:?} {}",
                v.read_page(&who, id).unwrap(),
                v.read_body(&who, id).unwrap(),
                v.read_chunks(&who, id).unwrap(),
                v.read_versions(&who, id).unwrap(),
                e.store.newest().readable(&who).unwrap().contains(id as u32)
            ));
        }
        let raw = v.unchecked();
        let mut links = 0;
        raw.each_link(|to, from, _| links += u32::from(to == id || from == id))
            .unwrap();
        out.push(format!(
            "{:?} {:?} {:?} {links} {:?}",
            raw.page_at("s", slug).unwrap(),
            raw.get::<Page>(id, 0).unwrap(),
            raw.backlinks(id).unwrap(),
            raw.facts_of(id).unwrap()
        ));
        out.push(
            e.store
                .newest()
                .by_kind
                .values()
                .any(|k| k.contains(id as u32))
                .to_string(),
        );
        let mut asked = vec![
            Change::RestorePage { page: id },
            Change::DeletePage {
                source: "s".into(),
                slug: slug.into(),
                at: "t".into(),
            },
            Change::SetFields {
                source: "s".into(),
                slug: slug.into(),
                fields: serde_json::Map::new(),
            },
            Change::Rename {
                source: "s".into(),
                from: slug.into(),
                to: "y".into(),
            },
            page(
                "c",
                "concept",
                json!({ "synthesized_by": "cycle" }),
                &[slug],
            ),
            page(slug, "note", json!({ "readable_by": ["alice"] }), &[]),
            Change::PurgePage { page: id },
        ];
        asked.extend(
            asked
                .clone()
                .into_iter()
                .map(|c| by(&Caller::member("bob"), c))
                .collect::<Vec<_>>(),
        );
        for c in asked {
            let mut answer = e.commit(&c, None);
            if let Ok(a) = &mut answer {
                a["lsn"] = 0.into();
            }
            out.push(format!("{answer:?}"));
        }
        out.into_iter()
            .map(|s| {
                s.replace(slug, "SLUG")
                    .replace(&format!("Number({id})"), "ID")
            })
            .collect()
    };
    let (a, b) = (about(kept, "kept/m"), about(gone, "kept/x"));
    assert_eq!(a, b);
    assert!(
        a.iter().any(|x| x.contains("input_missing"))
            && a.iter().any(|x| x.contains("page_purged")),
        "control: {a:?}"
    );
    // The name is free again: as an alias, for a renamed page, and then for a new one.
    number(&e, &page("z", "note", json!({}), &[]));
    e.commit(
        &Change::AddAlias {
            source: "s".into(),
            slug: "z".into(),
            alias: "kept/m".into(),
        },
        None,
    )
    .unwrap();
    e.commit(
        &Change::Rename {
            source: "s".into(),
            from: "z".into(),
            to: "kept/m".into(),
        },
        None,
    )
    .unwrap();
    assert!(!sees(&e, &Caller::member("bob"), made));
}

/// With the record a page is read by nobody who couldn't read it if the purged page had never been.
#[test]
fn it_never_opens_a_page() {
    let e = brain(&dir("opens"));
    let (mut with, mut without) = (Vec::new(), Vec::new());
    for (first, _) in FIRST.iter().enumerate() {
        for made in CHAINS {
            let (a, b) = (
                Chain {
                    made,
                    first,
                    at: format!("with {made}"),
                },
                Chain {
                    made,
                    first,
                    at: format!("without {made}"),
                },
            );
            let pages = start(&e, &a);
            purge(&e, pages[0][0].0);
            // A synthesized page can't be saved without what it was made from.
            if made.starts_with("concept") {
                continue;
            }
            for n in 1..3 {
                e.commit(&b.save(n), None).unwrap();
            }
            with.push(a);
            without.push(b);
        }
    }
    let (with, without) = (readers(&e, &with), readers(&e, &without));
    let mut closed = 0;
    for (w, o) in with.iter().zip(&without) {
        for n in 1..3 {
            let (w, o) = (w[n].unwrap(), o[n].unwrap());
            assert_eq!(w & !o, 0, "opened to {:?}", names(w & !o));
            closed += u32::from(w != o);
        }
    }
    assert!(
        closed > 5 && with.iter().flatten().flatten().any(|b| *b != 0),
        "control: it closes some and leaves others open"
    );
}

/// One is there exactly while a page depends on it, whatever happened, and none is left once the whole chain is purged.
#[test]
fn it_goes_with_the_last_page_that_needs_it() {
    let e = brain(&dir("goes"));
    for (first, _) in FIRST.iter().enumerate() {
        for made in CHAINS {
            for order in [
                [0, 1, 2],
                [0, 2, 1],
                [1, 0, 2],
                [1, 2, 0],
                [2, 0, 1],
                [2, 1, 0],
            ] {
                let chain = Chain {
                    made,
                    first,
                    at: format!("goes {made} {order:?}"),
                };
                let ids = start(&e, &chain).map(|p| p[0].0);
                for (i, n) in order.into_iter().enumerate() {
                    purge(&e, ids[n]);
                    let there = |n: usize| n < 3 && !order[..=i].contains(&n);
                    // What a purged page was synthesized from no longer matters to anything.
                    let expected: Vec<u64> = (0..3)
                        .filter(|n| {
                            !there(*n)
                                && (there(n + 1)
                                    || (n + 2..3).any(there) && !made.starts_with("concept"))
                        })
                        .map(|n| ids[n])
                        .collect();
                    assert_eq!(
                        records(&e).iter().map(|r| r.0).collect::<Vec<_>>(),
                        expected,
                        "{made} {order:?} after {}",
                        i + 1
                    );
                }
            }
        }
    }
    // Deleted, the page can be restored, so it stays. Saved without its origin, it no longer needs it.
    let (m, b) = (
        number(
            &e,
            &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
        ),
        number(&e, &page("b", "note", json!({ "derived_from": "m" }), &[])),
    );
    purge(&e, m);
    e.commit(
        &Change::DeletePage {
            source: "s".into(),
            slug: "b".into(),
            at: "t".into(),
        },
        None,
    )
    .unwrap();
    assert_eq!(records(&e).len(), 1);
    e.commit(&Change::RestorePage { page: b }, None).unwrap();
    assert!(!sees(&e, &Caller::member("bob"), b));
    number(&e, &page("b", "note", json!({}), &[]));
    assert!(records(&e).is_empty() && sees(&e, &Caller::member("bob"), b));
    // Two pages that name each other, and one that names itself, keep nothing alive.
    let ring = [("r1", "r2"), ("r2", "r1"), ("r3", "r3")].map(|(slug, from)| {
        number(
            &e,
            &page(slug, "note", json!({ "derived_from": from }), &[]),
        )
    });
    for r in ring {
        purge(&e, r);
    }
    assert!(records(&e).is_empty());
}

/// Stopped at each disk write while the last page that needs it is purged. Before that page is gone the record is there and closes it, and after it nothing is.
#[test]
fn it_goes_also_when_the_purge_is_interrupted() {
    let (mut before, mut after) = (0, 0);
    for n in 0.. {
        let d = dir("interrupted");
        let e = brain(&d);
        let m = number(
            &e,
            &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
        );
        let b = number(
            &e,
            &page(
                "b",
                "note",
                json!({ "derived_from": "m", "visibility": "world" }),
                &[],
            ),
        );
        e.checkpoint().unwrap();
        e.store.io.fail_after.store(n, Relaxed);
        let done = [m, b]
            .into_iter()
            .all(|p| e.commit(&Change::PurgePage { page: p }, None).is_ok());
        drop(e);
        let e = open(&d);
        let v = e.store.snapshot().unwrap();
        let there = |p: u64| v.unchecked().get::<Page>(p, 0).unwrap().is_some();
        assert_eq!(
            records(&e).len(),
            usize::from(!there(m) && there(b)),
            "stopped at write {n}"
        );
        assert!(
            !there(b) || !sees(&e, &Caller::member("bob"), b),
            "stopped at write {n}"
        );
        assert!(!done || !there(m) && !there(b));
        if there(b) {
            before += 1;
        } else {
            after += 1;
        }
        for p in [m, b] {
            purge(&e, p);
        }
        assert!(records(&e).is_empty());
        if done {
            break;
        }
    }
    assert!(before > 3 && after > 1, "{before} {after}");
}

/// Two brains: in one the page was made, read by alice alone, and purged; in the other it never was. Everybody else asks and saves the same in both,
/// and every answer they get is the same.
#[test]
fn whoever_could_not_read_the_purged_page_can_not_tell_that_it_was_there() {
    let shut = |more: Value| {
        let mut f = json!({ "visibility": "world", "readable_by": ["alice"] });
        f.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        f
    };
    let brains = [true, false].map(|was| {
        let e = brain(&dir(&format!("tell-{was}")));
        // The other brain has an unrelated page in its place, so that both count alike.
        let m = number(
            &e,
            &page(
                if was { "m" } else { "unrelated" },
                "note",
                json!({ "readable_by": ["alice"] }),
                &[],
            ),
        );
        number(
            &e,
            &page("b", "note", shut(json!({ "derived_from": "m" })), &[]),
        );
        number(
            &e,
            &page("a", "atom", shut(json!({ "source_slug": "m" })), &[]),
        );
        assert_eq!(purge(&e, m)["access_record_left"], was);
        e
    });
    let outside: Vec<_> = callers()
        .into_iter()
        .filter(|c| !c.0.starts_with("alice"))
        .collect();
    let views = |e: &Engine| -> Vec<Vec<u32>> {
        outside
            .iter()
            .map(|(_, c)| {
                let set = e.store.newest().readable(c).unwrap();
                for p in 1..60 {
                    assert_eq!(
                        e.store
                            .snapshot()
                            .unwrap()
                            .read_page(c, p)
                            .unwrap()
                            .is_some(),
                        set.contains(p as u32)
                    );
                }
                set.iter().collect()
            })
            .collect()
    };
    let mut read = 0;
    for (i, (name, who)) in outside.iter().enumerate() {
        let own = |kind: &str, front: Value, inputs: &[&str]| {
            page(&format!("own/{i}-{kind}"), kind, front, inputs)
        };
        let changes = [
            own("note", json!({ "derived_from": "m" }), &[]),
            own(
                "atom",
                json!({ "source_slug": "m", "visibility": "world" }),
                &[],
            ),
            own(
                "event",
                json!({ "captured_via": "life-chronicle:x", "event": { "depth": "m" }, "visibility": "world" }),
                &[],
            ),
            own(
                "concept",
                json!({ "synthesized_by": "cycle", "visibility": "world" }),
                &["m"],
            ),
            own("plain", json!({}), &[]),
            Change::SetFields {
                source: "s".into(),
                slug: format!("own/{i}-plain"),
                fields: json!({ "derived_from": "m" }).as_object().unwrap().clone(),
            },
            page("b", "note", shut(json!({ "derived_from": "m" })), &[]),
            Change::RestorePage { page: 1 },
            Change::PurgePage { page: 1 },
        ];
        for c in changes {
            // With the other settings the owner could read it.
            for settings in if *name == "owner" { 0..2 } else { 0..4 } {
                let [a, b] = [0, 1].map(|n| {
                    let e = &brains[n];
                    e.commit(&chain::settings(settings), None).unwrap();
                    let done = e.commit(&by(who, c.clone()), None);
                    let seen = views(e);
                    let mine = done
                        .as_ref()
                        .ok()
                        .and_then(|d| d["page"].as_u64())
                        .map(|p| sees(e, who, p));
                    (format!("{done:?}"), seen, mine)
                });
                // The owner may save what others wrote, so a page of the owner's that names it is closed to others. The owner reads it and is told nothing.
                if *name == "owner" {
                    assert_eq!((&a.0, &a.2), (&b.0, &b.2), "{name}: {c:?}");
                    let own = outside.iter().position(|o| o.0 == "owner").unwrap();
                    assert_eq!(a.1[own], b.1[own]);
                } else {
                    assert_eq!(a, b, "{name}: {c:?}");
                }
                read += u32::from(a.2 == Some(true));
            }
        }
        // What the owner's pages differ in is out of the way for the next.
        if *name == "owner" {
            for e in &brains {
                for p in 1..60 {
                    let v = e
                        .store
                        .snapshot()
                        .unwrap()
                        .unchecked()
                        .get::<Page>(p, 0)
                        .unwrap();
                    if v.is_some_and(|v| v.slug.starts_with(&format!("own/{i}-"))) {
                        purge(e, p);
                    }
                }
            }
        }
    }
    assert!(read > 20, "control: they read what they saved, {read}");
    // Alice could read it, so for what she saves it counts.
    let mine = brains.each_ref().map(|e| {
        let p = number(
            e,
            &by(
                &Caller::member("alice"),
                page("own/alice", "note", json!({ "derived_from": "m" }), &[]),
            ),
        );
        e.commit(&chain::settings(2), None).unwrap();
        (
            sees(e, &Caller::member("alice"), p),
            sees(e, &Caller::member("bob"), p),
        )
    });
    assert_eq!(mine, [(true, false), (true, true)]);
}

/// Every order again, with the saves made by alice, who may read the first page, and by bob, who may not. Nobody new reads a page, except the writer
/// of a page that is new.
#[test]
fn a_page_saved_again_by_somebody_else_opens_to_nobody_new() {
    let mut saved = 0;
    let limited = |who: &str, private: bool| Caller {
        sources: Some(["s".to_owned()].into()),
        private_sources: private.then(|| "s".to_owned()).into_iter().collect(),
        ..Caller::member(who)
    };
    let savers = [
        ("alice", Caller::member("alice")),
        ("bob", Caller::member("bob")),
        ("alice", limited("alice", false)),
        ("alice", limited("alice", true)),
        ("bob", limited("bob", false)),
        ("bob", limited("bob", true)),
    ];
    for (i, (writer, saver)) in savers.into_iter().enumerate() {
        let e = brain(&dir(&format!("again-{i}")));
        let (mut chains, mut plain) = (Vec::new(), Vec::new());
        for (first, _) in FIRST.iter().enumerate() {
            for made in CHAINS {
                let before = Chain {
                    made,
                    first,
                    at: format!("plain {made}"),
                };
                start(&e, &before);
                each_order(2, |steps| {
                    // Each order ends with that member saving one page again.
                    for last in 9..12 {
                        let steps = [steps, &[last]].concat();
                        let chain = Chain {
                            made,
                            first,
                            at: format!("{made} {steps:?}"),
                        };
                        if run(&e, &chain, &steps, |c| by(&saver, c)).is_some() {
                            chains.push((chain, steps, plain.len()));
                        }
                    }
                });
                plain.push(before);
            }
        }
        let plain = readers(&e, &plain);
        let own: u32 = (0..4 * callers().len())
            .filter(|b| callers()[b % callers().len()].0.starts_with(writer))
            .map(|b| 1 << b)
            .sum();
        for ((chain, steps, p), found) in chains.iter().zip(readers(
            &e,
            &chains.iter().map(|c| c.0.clone()).collect::<Vec<_>>(),
        )) {
            for n in 0..3 {
                if let Some(is) = found[n] {
                    let new = is & !plain[*p][n].unwrap();
                    assert_eq!(
                        new & !own,
                        0,
                        "{writer} saved; made as {}; the first page: {}; {}: the {n}. page opened to {:?}",
                        chain.made,
                        FIRST[chain.first],
                        tell(steps),
                        names(new & !own)
                    );
                }
            }
        }
        saved += chains.len();
    }
    println!("{saved} orders");
    assert!(saved > 1000);
}

/// Every order again, ending with two saves of a page by two people, in both orders, the second with other text. The first one doesn't read the second's
/// text unless they read the page before anything happened.
#[test]
fn an_earlier_saver_reads_no_later_text() {
    let (mut saved, mut kept_out) = (0, 0);
    for (first_saver, second) in [
        ("alice", "bob"),
        ("bob", "alice"),
        ("bob", ""),
        ("alice", ""),
    ] {
        let e = brain(&dir(&format!("earlier-{first_saver}-{second}")));
        let (mut chains, mut plain) = (Vec::new(), Vec::new());
        for (first, _) in FIRST.iter().enumerate() {
            for made in CHAINS {
                let before = Chain {
                    made,
                    first,
                    at: format!("plain {made}"),
                };
                start(&e, &before);
                each_order(2, |steps| {
                    for n in 0..3 {
                        let chain = Chain {
                            made,
                            first,
                            at: format!("{made} {steps:?} {n}"),
                        };
                        if run(&e, &chain, &[steps, &[9 + n]].concat(), |c| {
                            by(&Caller::member(first_saver), c)
                        })
                        .is_none()
                        {
                            continue;
                        }
                        // The first save was refused, as purged text is, so there is nothing of theirs.
                        if e.store
                            .snapshot()
                            .unwrap()
                            .unchecked()
                            .page_at("s", &chain.slug(n))
                            .unwrap()
                            .is_none()
                        {
                            continue;
                        }
                        let Change::PutPage {
                            mut page,
                            mut body,
                            chunks,
                            links,
                            entries,
                            expected_revision,
                            at,
                        } = chain.save(n)
                        else {
                            unreachable!()
                        };
                        page.content_hash += " later";
                        body.truth += " later";
                        let later = Change::PutPage {
                            page,
                            body,
                            chunks,
                            links,
                            entries,
                            expected_revision,
                            at,
                        };
                        match e.commit(
                            &if second.is_empty() {
                                later
                            } else {
                                by(&Caller::member(second), later)
                            },
                            None,
                        ) {
                            Ok(_) => chains.push((chain, steps.to_vec(), n, plain.len())),
                            Err(Error::Refused(why)) => {
                                assert!(why.starts_with("input_missing"), "{why}")
                            }
                            Err(e) => panic!("{e:?}"),
                        }
                    }
                });
                plain.push(before);
            }
        }
        let plain = readers(&e, &plain);
        let theirs = |who: &str| -> u32 {
            (0..4 * callers().len())
                .filter(|b| !who.is_empty() && callers()[b % callers().len()].0.starts_with(who))
                .map(|b| 1 << b)
                .sum()
        };
        for ((chain, steps, n, p), found) in chains.iter().zip(readers(
            &e,
            &chains.iter().map(|c| c.0.clone()).collect::<Vec<_>>(),
        )) {
            let (is, was) = (found[*n].unwrap(), plain[*p][*n].unwrap());
            let new = is & !was & !theirs(second);
            assert_eq!(
                new,
                0,
                "{first_saver}, then {second:?} saved; made as {}; the first page: {}; {}, save again {n}: opened to {:?}",
                chain.made,
                FIRST[chain.first],
                tell(steps),
                names(new)
            );
            kept_out += u32::from(theirs(first_saver) & !was & !is != 0);
        }
        saved += chains.len();
    }
    println!("{saved} orders with two savers, in {kept_out} the first of them is kept out");
    assert!(saved > 1000 && kept_out > 100);
}

/// Rows from before the steps, with the keys of after them; then everything is saved again. And rows from after a purge, which hold its record.
#[test]
fn restoring_a_backup_opens_no_page() {
    let d = dir("backup");
    for folder in ["keys", "rows"] {
        std::fs::create_dir_all(d.join(folder)).unwrap();
    }
    let e = brain(&d.join("live"));
    e.store.add_key_copy(&d.join("keys/keys.bin")).unwrap();
    let mut chains = Vec::new();
    for (first, _) in FIRST.iter().enumerate() {
        for made in CHAINS {
            each_order(2, |steps| {
                let c = Chain {
                    made,
                    first,
                    at: format!("{made} {steps:?}"),
                };
                let pages = start(&e, &c);
                chains.push((c, steps.to_vec(), pages));
            });
        }
    }
    let list: Vec<Chain> = chains.iter().map(|c| c.0.clone()).collect();
    let before = readers(&e, &list);
    let old = e.store.backup(&d.join("rows/old.redb")).unwrap();
    for (c, steps, pages) in &mut chains {
        let _ = go(&e, c, pages, steps, |c| c);
    }
    let after = readers(&e, &list);
    let new = e.store.backup(&d.join("rows/new.redb")).unwrap();
    let kept = records(&e).len();
    assert!(kept > 50, "{kept}");
    drop(e);
    let opened = |found: &[[Option<u32>; 3]], was: &[[Option<u32>; 3]], but: u32| {
        let mut n = 0;
        for (i, (f, w)) in found.iter().zip(was).enumerate() {
            for p in 0..3 {
                if let (Some(f), Some(w)) = (f[p], w[p]) {
                    assert_eq!(
                        f & !w & !but,
                        0,
                        "{} {:?} {}: page {p} opened to {:?}",
                        list[i].made,
                        FIRST[list[i].first],
                        tell(&chains[i].1),
                        names(f & !w & !but)
                    );
                    n += u32::from(f != 0);
                }
            }
        }
        assert!(n > 0, "control");
    };
    restore(&new.rows, &new.keys[0], &d.join("new")).unwrap();
    let r = open(&d.join("new"));
    assert_eq!(records(&r).len(), kept);
    assert_eq!(readers(&r, &list), after);
    drop(r);
    restore(&old.rows, &new.keys[0], &d.join("old")).unwrap();
    let r = open(&d.join("old"));
    opened(&readers(&r, &list), &before, 0);
    drop(r);
    for writer in ["", "alice", "bob"] {
        let at = d.join(format!("old-{writer}"));
        restore(&old.rows, &new.keys[0], &at).unwrap();
        let r = open(&at);
        for c in &list {
            for n in 0..3 {
                let c = c.save(n);
                match r.commit(
                    &if writer.is_empty() {
                        c
                    } else {
                        by(&Caller::member(writer), c)
                    },
                    None,
                ) {
                    Ok(_) | Err(Error::Refused(_)) => {}
                    Err(e) => panic!("{e:?}"),
                }
            }
        }
        let own: u32 = (0..4 * callers().len())
            .filter(|b| !writer.is_empty() && callers()[b % callers().len()].0.starts_with(writer))
            .map(|b| 1 << b)
            .sum();
        opened(&readers(&r, &list), &before, own);
    }
}

/// A writer whose credential reads only some sources, or private pages only through a grant, could read the purged page all the same.
#[test]
fn the_record_counts_for_a_writer_who_could_read_the_page_through_a_grant() {
    let alice = |sources: Option<&str>, private: Option<&str>| Caller {
        sources: sources.map(|s| [s.to_owned()].into()),
        private_sources: private.map(|s| s.to_owned()).into_iter().collect(),
        ..Caller::member("alice")
    };
    for (i, (front, who)) in [
        (json!({ "readable_by": ["alice"] }), alice(Some("s"), None)),
        (json!({ "visibility": "private" }), alice(None, Some("s"))),
        (
            json!({ "visibility": "private" }),
            alice(Some("s"), Some("s")),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let e = brain(&dir(&format!("grant-{i}")));
        e.commit(&chain::settings(2), None).unwrap();
        let new = |slug: &str| {
            number(
                &e,
                &by(
                    &who,
                    page(slug, "note", json!({ "derived_from": "m" }), &[]),
                ),
            )
        };
        let m = number(&e, &page("m", "note", front, &[]));
        let before = new("before");
        assert!(!sees(&e, &Caller::member("bob"), before));
        purge(&e, m);
        assert!(!sees(&e, &Caller::member("bob"), new("after")), "case {i}");
    }
}

/// Bob saved a page under a name whose page was made from the purged one, and reads it as its writer. Once somebody else's text is on it, he doesn't.
#[test]
fn a_writer_reads_only_the_own_text() {
    let e = brain(&dir("own-text"));
    let (alice, bob) = (Caller::member("alice"), Caller::member("bob"));
    let saved = |who: &Caller, text: &str| {
        let Change::PutPage {
            page,
            mut body,
            chunks,
            links,
            entries,
            expected_revision,
            at,
        } = page("b", "note", json!({ "derived_from": "m" }), &[])
        else {
            unreachable!()
        };
        body.truth = text.into();
        number(
            &e,
            &by(
                who,
                Change::PutPage {
                    page: Page {
                        content_hash: text.into(),
                        ..page
                    },
                    body,
                    chunks,
                    links,
                    entries,
                    expected_revision,
                    at,
                },
            ),
        )
    };
    let m = number(
        &e,
        &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
    );
    saved(&alice, "one");
    purge(&e, m);
    e.commit(
        &Change::DeletePage {
            source: "s".into(),
            slug: "b".into(),
            at: "t".into(),
        },
        None,
    )
    .unwrap();
    let b = saved(&bob, "two");
    assert!(sees(&e, &bob, b) && !sees(&e, &Caller::default(), b));
    saved(&bob, "three");
    e.commit(
        &by(
            &alice,
            Change::SetFields {
                source: "s".into(),
                slug: "b".into(),
                fields: serde_json::Map::new(),
            },
        ),
        None,
    )
    .unwrap();
    assert!(sees(&e, &bob, b), "nothing was changed by anybody else");
    saved(&alice, "four");
    assert!(!sees(&e, &bob, b));
}

/// A change by somebody else that adds no origin and no text tells a page's writer nothing about a purged page.
#[test]
fn renaming_tagging_or_restoring_a_page_does_not_close_it_to_its_writer() {
    let (alice, bob) = (Caller::member("alice"), Caller::member("bob"));
    let owner = Caller::member("owner");
    let tag = |slug: &str| Change::SetFields {
        source: "s".into(),
        slug: slug.into(),
        fields: json!({ "tags": ["x"] }).as_object().unwrap().clone(),
    };
    for made_before in [false, true] {
        for (i, asked) in [None, Some(Caller::local()), Some(owner.clone())]
            .into_iter()
            .enumerate()
        {
            let e = brain(&dir(&format!("tag-{made_before}-{i}")));
            e.commit(&chain::settings(1), None).unwrap();
            let ask = |c: Change| {
                e.commit(
                    &match &asked {
                        Some(who) => by(who, c),
                        None => c,
                    },
                    None,
                )
                .unwrap();
            };
            let m = number(
                &e,
                &page("m", "note", json!({ "readable_by": ["bob"] }), &[]),
            );
            number(
                &e,
                &page("other", "note", json!({ "derived_from": "m" }), &[]),
            );
            if made_before {
                number(
                    &e,
                    &by(&bob, page("a", "note", json!({ "derived_from": "m" }), &[])),
                );
            }
            purge(&e, m);
            if made_before {
                ask(Change::DeletePage {
                    source: "s".into(),
                    slug: "a".into(),
                    at: "t".into(),
                });
            }
            let a = number(
                &e,
                &by(
                    &alice,
                    page("a", "note", json!({ "derived_from": "m" }), &[]),
                ),
            );
            assert!(sees(&e, &alice, a));
            for (step, c) in [
                tag("a"),
                Change::Rename {
                    source: "s".into(),
                    from: "a".into(),
                    to: "b".into(),
                },
                Change::DeletePage {
                    source: "s".into(),
                    slug: "b".into(),
                    at: "t".into(),
                },
                Change::RestorePage { page: a },
            ]
            .into_iter()
            .enumerate()
            {
                if made_before && i == 2 && step == 0 {
                    continue;
                }
                ask(c);
                assert!(
                    step == 2 || sees(&e, &alice, a),
                    "made before: {made_before}, asked by {i}, step {step}"
                );
            }
            assert_eq!(sees(&e, &Caller::default(), a), !made_before);
        }
    }
}

/// Rows with a record, restored with the keys from after the last page that needed it was purged.
#[test]
fn a_restore_drops_a_record_that_nothing_needs_any_more() {
    for kind in ["concept", "note"] {
        let d = dir(&format!("orphan-{kind}"));
        for folder in ["keys", "rows"] {
            std::fs::create_dir_all(d.join(folder)).unwrap();
        }
        let e = brain(&d.join("live"));
        e.store.add_key_copy(&d.join("keys/keys.bin")).unwrap();
        let m = number(
            &e,
            &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
        );
        let c = number(
            &e,
            &if kind == "concept" {
                page("c", kind, json!({ "synthesized_by": "cycle" }), &["m"])
            } else {
                page("c", kind, json!({ "derived_from": "m" }), &[])
            },
        );
        purge(&e, m);
        let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
        purge(&e, c);
        assert!(records(&e).is_empty());
        restore(&b.rows, &b.keys[0], &d.join("restored")).unwrap();
        assert!(records(&open(&d.join("restored"))).is_empty(), "{kind}");
    }
}

/// The limit: once a page and everything made from it are purged nothing says they were there, so other text under the old name is a new page.
#[test]
fn new_text_after_everything_is_purged_is_a_new_page() {
    let e = brain(&dir("new-text"));
    let saved = |text: &str| {
        let Change::PutPage {
            page,
            body,
            chunks,
            links,
            entries,
            expected_revision,
            at,
        } = page("b", "note", json!({ "derived_from": "m" }), &[])
        else {
            unreachable!()
        };
        Change::PutPage {
            page: Page {
                content_hash: text.into(),
                ..page
            },
            body,
            chunks,
            links,
            entries,
            expected_revision,
            at,
        }
    };
    let (m, b) = (
        number(
            &e,
            &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
        ),
        number(&e, &saved("one")),
    );
    for p in [m, b] {
        purge(&e, p);
    }
    assert!(format!("{:?}", e.commit(&saved("one"), None)).contains("page_purged"));
    let new = number(&e, &saved("two"));
    assert!(sees(&e, &Caller::member("bob"), new));
}
