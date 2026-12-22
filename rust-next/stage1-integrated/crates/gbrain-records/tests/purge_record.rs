//! What a purge leaves while a page made from the purged one is there: who could read it, and nothing else. One test for each thing asked of it.

use gbrain_records::access::Caller;
use gbrain_records::backup::restore;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::Error;
use serde_json::{Value, json};
use std::collections::BTreeSet;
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
                "concept",
                json!({ "derived_from": "m", "visibility": "world", "synthesized_by": "cycle" }),
                &["m"],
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
                                assert!(why.starts_with("input_missing"), "{why:?}")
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

/// The same when what somebody else changes isn't the page's text but a part of it, a link or an entry.
#[test]
fn a_writer_loses_the_page_when_any_part_of_it_is_somebody_elses() {
    let (alice, bob) = (Caller::member("alice"), Caller::member("bob"));
    let front = || json!({ "derived_from": "m" });
    for part in ["none", "chunk", "one chunk more", "link", "entry"] {
        let e = brain(&dir(&format!("part-{part}")));
        let m = number(
            &e,
            &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
        );
        number(&e, &page("other", "note", json!({}), &[]));
        number(&e, &page("b", "note", front(), &[]));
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
        let b = number(&e, &by(&bob, page("b", "note", front(), &[])));
        assert!(sees(&e, &bob, b));
        let Change::PutPage {
            page,
            body,
            mut chunks,
            mut links,
            mut entries,
            expected_revision,
            at,
        } = page("b", "note", front(), &[])
        else {
            unreachable!()
        };
        match part {
            "chunk" => chunks[0].text = "by alice".into(),
            "one chunk more" => chunks.push(Chunk {
                text: "by alice".into(),
                ..Chunk::default()
            }),
            "link" => links.push((
                "other".into(),
                Link {
                    kind: "mentions".into(),
                    context: "by alice".into(),
                    ..Link::default()
                },
            )),
            "entry" => entries.push(TimelineEntry {
                summary: "by alice".into(),
                ..TimelineEntry::default()
            }),
            _ => {}
        }
        number(
            &e,
            &by(
                &alice,
                Change::PutPage {
                    page,
                    body,
                    chunks,
                    links,
                    entries,
                    expected_revision,
                    at,
                },
            ),
        );
        assert_eq!(sees(&e, &bob, b), part == "none", "{part}");
    }
}

/// Two brains with a page that names m in a field and by a link, and one made from that page: the numbers of the three, and the field and kind.
type TwoWays = ([Engine; 2], [u64; 3], &'static str, &'static str);
fn named_in_two_ways(name: &str) -> impl Iterator<Item = TwoWays> {
    [
        ("derived_from", "concept"),
        ("derived_from", "note"),
        ("source_slug", "atom"),
        ("source_slug", "question"),
    ]
    .into_iter()
    .map(move |(field, kind)| {
        let twins =
            ["purged", "deleted"].map(|t| brain(&dir(&format!("{name}-{field}-{kind}-{t}"))));
        let mut pages = [0; 3];
        for e in &twins {
            e.commit(&chain::settings(3), None).unwrap();
            pages = [
                page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
                page("c", kind, two_ways(field, "m", kind), &["m"]),
                page("d", "concept", json!({ "synthesized_by": "cycle" }), &["c"]),
            ]
            .map(|p| number(e, &p));
        }
        (twins, pages, field, kind)
    })
}
fn two_ways(field: &str, to: &str, kind: &str) -> Value {
    if kind == "concept" {
        json!({ field: to, "synthesized_by": "cycle" })
    } else {
        json!({ field: to })
    }
}
fn delete(e: &Engine, slug: &str) {
    e.commit(
        &Change::DeletePage {
            source: "s".into(),
            slug: slug.into(),
            at: "t".into(),
        },
        None,
    )
    .unwrap();
}

/// A page can name the purged one in a field and by a link. Saved again with one of them, it is read by nobody who couldn't if the other page were only
/// deleted. The record stays until the page names it in no way.
#[test]
fn a_page_that_names_the_purged_one_in_two_ways_stays_closed_until_it_names_it_in_none() {
    let bob = Caller::member("bob");
    let (mut opened, mut lost) = (Vec::new(), Vec::new());
    for ([purged, deleted], [m, c, _], field, kind) in named_in_two_ways("two-ways") {
        assert!(!sees(&purged, &bob, c), "{kind} {field}");
        purge(&purged, m);
        delete(&deleted, "m");
        for (to, links) in [("m", vec![]), ("none", vec!["m"]), ("m", vec!["m"])] {
            let again = page("c", kind, two_ways(field, to, kind), &links);
            match purged.commit(&again, None) {
                Ok(_) => _ = number(&deleted, &again),
                Err(why) => assert!(
                    matches!(&why, Error::Refused(why) if why.starts_with("input_missing")),
                    "{why:?}"
                ),
            }
            let how = format!("{kind} with {field}: {to} and links to {links:?}");
            if sees(&purged, &bob, c) && !sees(&deleted, &bob, c) {
                opened.push(how.clone());
            }
            if records(&purged).len() != 1 {
                lost.push(how);
            }
        }
        number(
            &purged,
            &page("c", kind, two_ways(field, "none", kind), &[]),
        );
        assert!(records(&purged).is_empty());
    }
    assert!(
        opened.is_empty() && lost.is_empty(),
        "opened: {opened:#?}, without a record: {lost:#?}"
    );
}

/// Such a page is purged itself. What was made from it is read by nobody new, and the last purge takes the last record along.
#[test]
fn purging_a_page_that_names_the_purged_one_in_two_ways_opens_nothing() {
    let bob = Caller::member("bob");
    let mut opened = Vec::new();
    for ([purged, deleted], [m, c, d], field, kind) in named_in_two_ways("two-ways-purged") {
        for (page, slug) in [(m, "m"), (c, "c")] {
            purge(&purged, page);
            delete(&deleted, slug);
        }
        if sees(&purged, &bob, d) && !sees(&deleted, &bob, d) {
            opened.push(format!("{kind} with {field}"));
        }
        purge(&purged, d);
        assert!(records(&purged).is_empty());
    }
    assert!(opened.is_empty(), "opened what was made from: {opened:#?}");
}

/// The pages of a purged one's name are linked again after it is gone, so only a link says that one was made from it. Its first writer reads it until
/// somebody else's words are on it, whoever that is.
#[test]
fn a_writer_loses_a_page_that_only_a_link_ties_to_the_purged_one() {
    let bob = Caller::member("bob");
    for (kind, front) in [
        (
            "concept",
            json!({ "synthesized_by": "cycle", "visibility": "world" }),
        ),
        ("question", json!({ "visibility": "world" })),
    ] {
        for second in [Some("alice"), None] {
            let e = brain(&dir(&format!("linked-writer-{kind}-{second:?}")));
            let m = number(
                &e,
                &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
            );
            number(&e, &page("c", kind, front.clone(), &["m"]));
            purge(&e, m);
            delete(&e, "c");
            number(
                &e,
                &by(
                    &bob,
                    page("m", "meeting", json!({ "visibility": "world" }), &[]),
                ),
            );
            let saved = |text: &str| {
                let Change::PutPage {
                    page,
                    mut body,
                    chunks,
                    links,
                    entries,
                    expected_revision,
                    at,
                } = page("c", kind, front.clone(), &["m"])
                else {
                    unreachable!()
                };
                body.truth = text.into();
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
            let c = number(&e, &by(&bob, saved("of bob")));
            assert!(sees(&e, &bob, c) && !sees(&e, &Caller::default(), c));
            number(&e, &by(&bob, saved("of bob again")));
            assert!(sees(&e, &bob, c));
            let later = saved("of somebody else");
            number(
                &e,
                &match second {
                    Some(w) => by(&Caller::member(w), later),
                    None => later,
                },
            );
            assert!(!sees(&e, &bob, c), "{kind}, then saved by {second:?}");
        }
    }
}

/// A page is saved again and says no more what it was made from. Its older version is still read only by who may read that, whatever became of it.
#[test]
fn an_older_version_stays_closed_when_the_page_no_longer_says_what_it_was_made_from() {
    let (alice, bob) = (Caller::member("alice"), Caller::member("bob"));
    let made = [
        ("note", json!({ "derived_from": "m" }), false),
        ("atom", json!({ "source_slug": "m" }), false),
        (
            "event",
            json!({ "captured_via": "life-chronicle:meeting", "event": { "depth": "m" } }),
            false,
        ),
        ("concept", json!({ "synthesized_by": "cycle" }), true),
        ("question", json!({}), true),
    ];
    let versions = |e: &Engine, who: &Caller, c: u64| -> Vec<String> {
        e.store
            .snapshot()
            .unwrap()
            .read_versions(who, c)
            .unwrap()
            .into_iter()
            .map(|(_, v)| v.truth)
            .collect()
    };
    let mut open = Vec::new();
    for (kind, front, link) in &made {
        for closed_by in [
            json!({ "readable_by": ["alice"] }),
            json!({ "visibility": "private" }),
            json!({ "visibility": "world" }),
        ] {
            for then in [
                "stays",
                "is deleted",
                "is renamed",
                "is called otherwise",
                "is purged",
                "is purged first",
                "is replaced",
                "is purged and replaced",
            ] {
                let e = brain(&dir(&format!(
                    "versions-{kind}-{}-{then}",
                    closed_by.to_string().len()
                )));
                e.commit(&chain::settings(2), None).unwrap();
                let shut = closed_by != json!({ "visibility": "world" });
                let m = number(&e, &page("m", "note", closed_by.clone(), &[]));
                let mut front = front.clone();
                front["visibility"] = "world".into();
                let c = number(
                    &e,
                    &page("c", kind, front, if *link { &["m"] } else { &[] }),
                );
                assert_eq!(sees(&e, &bob, c), !shut, "{kind} {closed_by}");
                if then == "is purged first" {
                    purge(&e, m);
                }
                let Change::PutPage {
                    page: again,
                    mut body,
                    chunks,
                    links,
                    entries,
                    expected_revision,
                    at,
                } = page("c", "note", json!({ "visibility": "world" }), &[])
                else {
                    unreachable!()
                };
                body.truth = "open to all".into();
                number(
                    &e,
                    &Change::PutPage {
                        page: Page {
                            content_hash: "open".into(),
                            ..again
                        },
                        body,
                        chunks,
                        links,
                        entries,
                        expected_revision,
                        at,
                    },
                );
                match then {
                    "is deleted" => delete(&e, "m"),
                    "is renamed" => {
                        _ = e
                            .commit(
                                &Change::Rename {
                                    source: "s".into(),
                                    from: "m".into(),
                                    to: "moved".into(),
                                },
                                None,
                            )
                            .unwrap()
                    }
                    "is called otherwise" => {
                        e.commit(
                            &Change::Rename {
                                source: "s".into(),
                                from: "m".into(),
                                to: "moved".into(),
                            },
                            None,
                        )
                        .unwrap();
                        number(
                            &e,
                            &page("m", "meeting", json!({ "visibility": "world" }), &[]),
                        );
                    }
                    "is purged" => _ = purge(&e, m),
                    "is replaced" => {
                        delete(&e, "m");
                        number(
                            &e,
                            &page("m", "meeting", json!({ "visibility": "world" }), &[]),
                        );
                    }
                    "is purged and replaced" => {
                        purge(&e, m);
                        number(
                            &e,
                            &page("m", "meeting", json!({ "visibility": "world" }), &[]),
                        );
                    }
                    _ => {}
                }
                assert!(sees(&e, &bob, c) && sees(&e, &alice, c));
                let how = format!("{kind} from {closed_by}, which {then}");
                assert_eq!(
                    versions(
                        &e,
                        &Caller {
                            local: true,
                            ..Caller::default()
                        },
                        c
                    )
                    .len(),
                    1,
                    "{how}"
                );
                if !versions(&e, &bob, c).is_empty() && shut {
                    open.push(how.clone());
                }
                // Who may read the origin reads the version too, as long as anybody knows that.
                let known = !then.contains("purged");
                if known {
                    assert_eq!(
                        versions(&e, &alice, c).len(),
                        usize::from(closed_by["visibility"] != "private"),
                        "{how}"
                    );
                    assert_eq!(versions(&e, &bob, c).is_empty(), shut, "{how}");
                }
            }
        }
    }
    // An event whose meeting only had that name before, or has it as a second one, is as private as one whose meeting is missing.
    for moved in [true, false] {
        let e = brain(&dir(&format!("versions-meeting-{moved}")));
        number(
            &e,
            &page("m", "meeting", json!({ "visibility": "world" }), &[]),
        );
        let c = if moved {
            Change::Rename {
                source: "s".into(),
                from: "m".into(),
                to: "moved".into(),
            }
        } else {
            Change::AddAlias {
                source: "s".into(),
                slug: "m".into(),
                alias: "second".into(),
            }
        };
        e.commit(&c, None).unwrap();
        let c = number(
            &e,
            &page(
                "c",
                "event",
                json!({ "captured_via": "life-chronicle:meeting", "event": { "depth": if moved { "m" } else { "second" } } }),
                &[],
            ),
        );
        assert!(!sees(&e, &bob, c));
        let Change::PutPage {
            page: again,
            mut body,
            chunks,
            links,
            entries,
            expected_revision,
            at,
        } = page("c", "note", json!({ "visibility": "world" }), &[])
        else {
            unreachable!()
        };
        body.truth = "open to all".into();
        number(
            &e,
            &Change::PutPage {
                page: again,
                body,
                chunks,
                links,
                entries,
                expected_revision,
                at,
            },
        );
        assert!(sees(&e, &bob, c));
        if !versions(&e, &bob, c).is_empty() {
            open.push(format!("an event, its meeting renamed: {moved}"));
        }
    }
    assert!(open.is_empty(), "open: {open:#?}");
}

/// Pages had the name one after the other: one renamed since, one deleted, one purged, one live. What is made from the name, by a link or in a field, is
/// open only to who may read all of them, whichever of them is the restricted one. Whoever couldn't read the purged one isn't told of it.
#[test]
fn every_page_that_had_a_name_restricts_what_is_made_from_it() {
    let bob = Caller::member("bob");
    for shut in ["renamed", "deleted", "purged", "live", "none"] {
        for by_link in [true, false] {
            let e = brain(&dir(&format!("one-name-{shut}-{by_link}")));
            e.commit(&chain::settings(2), None).unwrap();
            let m = |which: &str| {
                number(
                    &e,
                    &page(
                        "m",
                        which,
                        if which == shut {
                            json!({ "readable_by": ["alice"] })
                        } else {
                            json!({})
                        },
                        &[],
                    ),
                )
            };
            let made = |slug: &str| {
                if by_link {
                    page(
                        slug,
                        "concept",
                        json!({ "synthesized_by": "cycle", "visibility": "world" }),
                        &["m"],
                    )
                } else {
                    page(
                        slug,
                        "note",
                        json!({ "derived_from": "m", "visibility": "world" }),
                        &[],
                    )
                }
            };
            m("renamed");
            e.commit(
                &Change::Rename {
                    source: "s".into(),
                    from: "m".into(),
                    to: "moved".into(),
                },
                None,
            )
            .unwrap();
            m("deleted");
            e.commit(
                &Change::DeletePage {
                    source: "s".into(),
                    slug: "m".into(),
                    at: "t".into(),
                },
                None,
            )
            .unwrap();
            let gone = m("purged");
            number(&e, &made("first"));
            purge(&e, gone);
            m("live");
            for who in [None, Some("alice"), Some("bob")] {
                let c = made(&format!("by {who:?}"));
                let c = number(
                    &e,
                    &match who {
                        Some(w) => by(&Caller::member(w), c),
                        None => c,
                    },
                );
                assert_eq!(
                    sees(&e, &bob, c),
                    shut == "none" || shut == "purged" && who == Some("bob"),
                    "{shut} is closed, link: {by_link}, saved by {who:?}"
                );
            }
            // Under a name that only the live page has, nothing else counts.
            if shut != "live" {
                e.commit(
                    &Change::Rename {
                        source: "s".into(),
                        from: "m".into(),
                        to: "mine".into(),
                    },
                    None,
                )
                .unwrap();
                let c = number(
                    &e,
                    &if by_link {
                        page(
                            "own",
                            "concept",
                            json!({ "synthesized_by": "cycle", "visibility": "world" }),
                            &["mine"],
                        )
                    } else {
                        page(
                            "own",
                            "note",
                            json!({ "derived_from": "mine", "visibility": "world" }),
                            &[],
                        )
                    },
                );
                assert!(sees(&e, &bob, c));
            }
        }
    }
}

/// A snapshot from before the purge reads the purged page as closed, also when the page made from it says nothing of it any more.
#[test]
fn a_snapshot_from_before_the_purge_opens_nothing_either() {
    let (alice, bob) = (Caller::member("alice"), Caller::member("bob"));
    let e = brain(&dir("old-snapshot"));
    e.commit(&chain::settings(2), None).unwrap();
    let m = number(
        &e,
        &page("m", "note", json!({ "readable_by": ["alice"] }), &[]),
    );
    let c = number(
        &e,
        &page(
            "c",
            "note",
            json!({ "derived_from": "m", "summary": "of m" }),
            &[],
        ),
    );
    let old = e.store.snapshot().unwrap();
    assert!(old.read_page(&alice, c).unwrap().is_some());
    purge(&e, m);
    e.commit(
        &Change::SetFields {
            source: "s".into(),
            slug: "c".into(),
            fields: json!({ "derived_from": null, "summary": null })
                .as_object()
                .unwrap()
                .clone(),
        },
        None,
    )
    .unwrap();
    assert!(sees(&e, &bob, c));
    assert_eq!(old.read_page(&bob, c).unwrap(), None);
}

/// The name that a page gives for what it was made from goes from a private page to an open one. It stays closed while the private one is there, or was purged.
#[test]
fn an_event_stays_closed_when_another_page_takes_the_name_of_its_private_meeting() {
    let bob = Caller::member("bob");
    let kinds = [
        (
            "event",
            json!({ "captured_via": "life-chronicle:meeting", "event": { "depth": "m" } }),
        ),
        ("atom", json!({ "source_slug": "m", "visibility": "world" })),
        (
            "note",
            json!({ "derived_from": "m", "visibility": "world" }),
        ),
    ];
    let open_meeting = |e: &Engine| {
        number(
            e,
            &page("m", "meeting", json!({ "visibility": "world" }), &[]),
        )
    };
    for (how, (kind, front)) in ["renamed", "deleted", "second name", "open"]
        .into_iter()
        .flat_map(|h| kinds.iter().map(move |k| (h, k)))
    {
        let made = || page("ev", kind, front.clone(), &[]);
        for purged in [false, true] {
            for event_first in [true, false] {
                let e = brain(&dir(&format!("{kind}-{how}-{purged}-{event_first}")));
                e.commit(&chain::settings(0), None).unwrap();
                let labels =
                    json!({ "visibility": if how == "open" { "world" } else { "private" } });
                let m = number(
                    &e,
                    &page(
                        if how == "second name" { "other" } else { "m" },
                        "note",
                        labels,
                        &[],
                    ),
                );
                if how == "second name" {
                    e.commit(
                        &Change::AddAlias {
                            source: "s".into(),
                            slug: "other".into(),
                            alias: "m".into(),
                        },
                        None,
                    )
                    .unwrap();
                }
                let before = event_first.then(|| number(&e, &made()));
                match how {
                    "renamed" | "open" => {
                        e.commit(
                            &Change::Rename {
                                source: "s".into(),
                                from: "m".into(),
                                to: "moved".into(),
                            },
                            None,
                        )
                        .unwrap();
                    }
                    "deleted" => {
                        e.commit(
                            &Change::DeletePage {
                                source: "s".into(),
                                slug: "m".into(),
                                at: "t".into(),
                            },
                            None,
                        )
                        .unwrap();
                    }
                    _ => {}
                }
                if purged {
                    purge(&e, m);
                }
                open_meeting(&e);
                let ev = before.unwrap_or_else(|| number(&e, &made()));
                // Nobody knows of a page that was purged before anything was made from it.
                let open = how == "open" || purged && !event_first;
                assert_eq!(
                    sees(&e, &bob, ev),
                    open,
                    "{kind}, {how}, purged: {purged}, made first: {event_first}"
                );
            }
        }
    }
}

/// What happens to one page opens no other to anybody whom the labels of a page it was made from keep out. That is every page that ever had the name it gives.
#[test]
fn no_change_to_one_page_opens_another_to_somebody_who_does_not_read_what_it_was_made_from() {
    #[derive(Clone)]
    struct P {
        id: u64,
        slug: String,
        before: Vec<String>,
        made_from: Vec<String>,
        linked: Vec<u64>,
        live: bool,
        there: bool,
        label: usize,
        read: Vec<bool>,
    }
    let e = brain(&dir("one-change"));
    for id in ["alice", "carol"] {
        e.commit(
            &Change::PutMember(Member {
                id: id.into(),
                groups: vec!["g".into()],
                labelled_only: id == "carol",
                ..Member::default()
            }),
            None,
        )
        .unwrap();
    }
    let callers = chain::callers();
    let labels = [
        json!({}),
        json!({ "readable_by": ["alice"] }),
        json!({ "visibility": "private" }),
        json!({ "visibility": "world" }),
        json!({ "visibility": "world" }),
    ];
    // Who reads a page that has only this label and was made from nothing, under each setting. Carol also misses what isn't labelled for her, and that
    // keeps nothing from her. So a label keeps her out where it keeps bob out.
    let bob = callers.iter().position(|(name, _)| *name == "bob").unwrap();
    let alone: Vec<u64> = labels
        .iter()
        .enumerate()
        .map(|(i, l)| number(&e, &page(&format!("alone/{i}"), "note", l.clone(), &[])))
        .collect();
    let by_label: Vec<Vec<Vec<bool>>> = (0..4)
        .map(|s| {
            e.commit(&chain::settings(s), None).unwrap();
            alone
                .iter()
                .map(|p| callers.iter().map(|(_, who)| sees(&e, who, *p)).collect())
                .collect()
        })
        .collect();
    let (mut opened, mut compared, mut allowed) = (Vec::new(), 0, 0);
    for seed in 0..std::env::var("TWINS").map_or(1500, |n| n.parse::<u64>().unwrap()) {
        let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
        let mut pick = |n: usize| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 20) as usize % n
        };
        e.commit(&chain::settings(seed as usize % 4), None).unwrap();
        let (mut pages, mut log): (Vec<P>, Vec<String>) = (Vec::new(), Vec::new());
        let slug = |n: usize| format!("{}/{seed}/{n}", if n == 0 { "kept" } else { "in" });
        for step in 0..14 {
            let what = if step < 3 { 0 } else { pick(12) };
            let live: Vec<usize> = (0..pages.len()).filter(|i| pages[*i].live).collect();
            let changed = match (what, live.is_empty()) {
                (0..=5, _) => {
                    let at = slug(pick(5));
                    // Saving a page again may open what was made from it, and that is the point of it.
                    if pages.iter().any(|p| p.live && p.slug == at) {
                        continue;
                    }
                    let label = pick(5);
                    let mut front = labels[label].clone();
                    let kind = ["note", "atom", "concept", "event", "event"][pick(5)];
                    let from = slug(pick(5));
                    let (mut links, mut made_from, mut linked) = (vec![], vec![], vec![]);
                    if from != at {
                        match kind {
                            "atom" => front["source_slug"] = from.clone().into(),
                            "event" => {
                                front["captured_via"] = "life-chronicle:meeting".into();
                                front["event"] = json!({ "depth": from.clone() });
                            }
                            // A link leads to the pages that had the name when it was saved.
                            "concept" => {
                                front["synthesized_by"] = "cycle".into();
                                links.push(from.as_str());
                                linked = pages
                                    .iter()
                                    .filter(|o| o.slug == from || o.before.contains(&from))
                                    .map(|o| o.id)
                                    .collect();
                            }
                            _ => front["derived_from"] = from.clone().into(),
                        }
                        if kind != "concept" {
                            made_from.push(from.clone());
                        }
                    }
                    log.push(format!("saves {at} as {kind} {front} from {links:?}"));
                    let Ok(answer) = e.commit(&page(&at, kind, front.clone(), &links), None) else {
                        log.push("  refused".into());
                        continue;
                    };
                    let id = answer["page"].as_u64().unwrap();
                    pages.retain(|p| p.id != id);
                    pages.push(P {
                        id,
                        slug: at,
                        before: vec![],
                        made_from,
                        linked,
                        live: true,
                        there: true,
                        label,
                        read: vec![false; callers.len()],
                    });
                    pages.len() - 1
                }
                (6 | 7, false) => {
                    let (i, to) = (live[pick(live.len())], slug(1 + pick(6)));
                    let from = pages[i].slug.clone();
                    let alias = what == 7 && pick(2) == 0;
                    let c = if alias {
                        Change::AddAlias {
                            source: "s".into(),
                            slug: from.clone(),
                            alias: to.clone(),
                        }
                    } else {
                        Change::Rename {
                            source: "s".into(),
                            from: from.clone(),
                            to: to.clone(),
                        }
                    };
                    if e.commit(&c, None).is_err() {
                        continue;
                    }
                    log.push(format!(
                        "{} {from} {to}",
                        if alias { "also calls" } else { "renames" }
                    ));
                    if alias {
                        pages[i].before.push(to);
                    } else {
                        pages[i].before.push(from);
                        pages[i].slug = to;
                    }
                    i
                }
                (8 | 9, false) => {
                    let i = live[pick(live.len())];
                    log.push(format!("deletes {}", pages[i].slug));
                    e.commit(
                        &Change::DeletePage {
                            source: "s".into(),
                            slug: pages[i].slug.clone(),
                            at: "t".into(),
                        },
                        None,
                    )
                    .unwrap();
                    pages[i].live = false;
                    i
                }
                (10, _) => {
                    let Some(i) = pages.iter().position(|p| p.there) else {
                        continue;
                    };
                    log.push(format!("purges {}", pages[i].slug));
                    purge(&e, pages[i].id);
                    (pages[i].live, pages[i].there) = (false, false);
                    i
                }
                _ => {
                    let Some(i) = (0..pages.len()).find(|i| {
                        !pages[*i].live
                            && pages[*i].there
                            && !pages.iter().any(|p| p.live && p.slug == pages[*i].slug)
                    }) else {
                        continue;
                    };
                    log.push(format!("restores {}", pages[i].slug));
                    e.commit(&Change::RestorePage { page: pages[i].id }, None)
                        .unwrap();
                    pages[i].live = true;
                    i
                }
            };
            let recorded = |id: u64| {
                e.store
                    .snapshot()
                    .unwrap()
                    .unchecked()
                    .get::<Left>(0, id)
                    .unwrap()
                    .is_some()
            };
            let was: Vec<Vec<bool>> = pages.iter().map(|p| p.read.clone()).collect();
            for (c, (_, who)) in callers.iter().enumerate() {
                let set = e.store.newest().readable(who).unwrap();
                for p in pages.iter_mut().filter(|p| p.live) {
                    p.read[c] = set.contains(p.id as u32);
                }
            }
            for (i, p) in pages
                .iter()
                .enumerate()
                .filter(|(i, p)| *i != changed && p.live)
            {
                for (c, (name, _)) in callers
                    .iter()
                    .enumerate()
                    .filter(|(c, _)| p.read[*c] && !was[i][*c])
                {
                    compared += 1;
                    // A page that is gone is read by who read it last, and nothing is known of a purged one that no page needed.
                    let shut = pages
                        .iter()
                        .filter(|o| {
                            o.id != p.id
                                && (o.there || recorded(o.id))
                                && (1..3).contains(&o.label)
                                && !by_label[seed as usize % 4][o.label]
                                    [if *name == "carol" { bob } else { c }]
                                && !o.read[c]
                                && (p.linked.contains(&o.id)
                                    || p.made_from
                                        .iter()
                                        .any(|n| o.slug == *n || o.before.contains(n)))
                        })
                        .map(|o| o.slug.clone())
                        .collect::<Vec<_>>();
                    if shut.is_empty() {
                        allowed += 1;
                    } else {
                        opened.push(format!(
                            "{} opened to {name} in brain {seed}, who doesn't read {shut:?}\n  {}",
                            p.slug,
                            log.join("\n  ")
                        ));
                    }
                }
            }
        }
    }
    println!(
        "{compared} times a page opened after a change to another, {allowed} of them to somebody whom nothing it was made from keeps out"
    );
    assert!(
        opened.is_empty(),
        "{} opened: {}",
        opened.len(),
        opened.iter().min_by_key(|w| w.len()).unwrap()
    );
    assert!(allowed > 100);
}

/// Two brains go through the same random changes, but what one purges the other only deletes, so there everything a page was made from still counts. Nobody
/// may read a page, or an older version of one, in the first that they don't read in the second. Then the first is started again, purged at random, and
/// restored from before that, and nobody reads more than they did.
#[test]
fn a_purge_opens_nothing_that_deleting_would_keep_closed() {
    /// `free`: nothing says any more what it was made from. `shut`: alice doesn't read it, and she reads all others here.
    #[derive(Clone, Default)]
    struct P {
        id: u64,
        slug: String,
        before: Vec<String>,
        front: Value,
        text: String,
        live: bool,
        purged: bool,
        free: bool,
        shut: bool,
        writer: &'static str,
        links: Vec<String>,
        linked: BTreeSet<usize>,
        once: BTreeSet<usize>,
        once_free: bool,
    }
    impl P {
        fn names(&self) -> Vec<String> {
            [&self.front["source_slug"], &self.front["event"]["depth"]]
                .into_iter()
                .chain(self.front["derived_from"].as_array().into_iter().flatten())
                .filter_map(Value::as_str)
                .map(|s| s.strip_suffix(".md").unwrap_or(s).to_owned())
                .collect()
        }
    }
    fn called(pages: &[P], name: &str, but: u64) -> Vec<usize> {
        (0..pages.len())
            .filter(|i| {
                pages[*i].id != but
                    && (pages[*i].slug == name || pages[*i].before.iter().any(|b| b == name))
            })
            .collect()
    }
    let seeds: u64 = std::env::var("TWINS").map_or(1500, |n| n.parse().unwrap());
    let from: u64 = std::env::var("TWINS_FROM").map_or(0, |n| n.parse().unwrap());
    let folders = [dir("twin-purged"), dir("twin-deleted")];
    let mut twins = folders.clone().map(|d| brain(&d));
    let limited = Caller {
        sources: Some(["s".to_owned()].into()),
        ..Caller::member("bob")
    };
    let both = Caller {
        acting_for: Some(vec!["member:alice".into(), "member:bob".into()]),
        ..Caller::default()
    };
    // The brain itself, a member who reads every page here, and others who don't. The last speaks for two and is let in to nothing as a writer.
    let savers: [(&'static str, &str, Option<Caller>); 6] = [
        ("", "the brain", None),
        ("", "the brain", None),
        ("alice", "alice", Some(Caller::member("alice"))),
        ("bob", "bob", Some(Caller::member("bob"))),
        ("bob", "bob in one source", Some(limited)),
        ("", "somebody for alice and bob", Some(both)),
    ];
    for e in &twins {
        // With these alice reads every page, also what was made from a restricted one.
        e.commit(&chain::settings(3), None).unwrap();
        for id in ["alice", "carol"] {
            e.commit(
                &Change::PutMember(Member {
                    id: id.into(),
                    groups: vec!["g".into()],
                    labelled_only: id == "carol",
                    ..Member::default()
                }),
                None,
            )
            .unwrap();
        }
    }
    let (mut all, mut told, mut wrote, mut olds) = (
        Vec::new(),
        Vec::new(),
        std::collections::HashMap::new(),
        Vec::new(),
    );
    let (callers, mut opened, mut kept_out) = (chain::callers(), Vec::new(), 0);
    for seed in from..from + seeds {
        let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
        let mut pick = |n: usize| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 20) as usize % n
        };
        let (mut pages, mut log): (Vec<P>, Vec<String>) = (Vec::new(), Vec::new());
        let slug = |n: usize| format!("{}/{seed}/{n}", if n == 0 { "kept" } else { "in" });
        let steps = 8 + pick(10);
        // An open snapshot keeps every page of the file since, so only the last pairs have one.
        let look_at = if seed % 25 == 0 && from + seeds - seed <= 1500 {
            4 + pick(steps - 4)
        } else {
            usize::MAX
        };
        // What the second brain keeps doesn't depend on its settings.
        let setting = if look_at == usize::MAX {
            seed as usize % 4
        } else {
            3
        };
        twins[1].commit(&chain::settings(setting), None).unwrap();
        for step in 0..steps {
            if step == look_at {
                olds.push((
                    seed,
                    twins.each_ref().map(|e| e.store.snapshot().unwrap()),
                    pages
                        .iter()
                        .filter(|p| p.live)
                        .map(|p| (p.id, p.writer))
                        .collect::<Vec<_>>(),
                ));
            }
            let gone = |id: u64| {
                twins[0]
                    .store
                    .snapshot()
                    .unwrap()
                    .unchecked()
                    .get::<Left>(0, id)
                    .unwrap()
                    .is_none()
            };
            let (what, live): (usize, Vec<usize>) = (
                if step < 4 { 0 } else { pick(14) },
                (0..pages.len()).filter(|i| pages[*i].live).collect(),
            );
            let one = if live.is_empty() {
                None
            } else {
                Some(live[pick(live.len())])
            };
            let (writer, who, saver) = &savers[pick(savers.len())];
            let asked = |c: Change| match saver {
                Some(s) => by(s, c),
                None => c,
            };
            // Nothing is known any more about a purged page that no page needed, and a writer who couldn't read one is not told about it.
            let unknown = |pages: &[P], origins: &BTreeSet<usize>, old: Option<&P>, id: u64| {
                // A field names whatever has the name. A link leads to the pages that had it when the link was saved.
                let had: BTreeSet<usize> = old
                    .iter()
                    .flat_map(|o| {
                        o.names()
                            .iter()
                            .flat_map(|n| called(pages, n, id))
                            .chain(o.linked.iter().copied())
                            .collect::<Vec<_>>()
                    })
                    .collect();
                let reads = |o: &P| match *who {
                    "the brain" => true,
                    "alice" => !o.shut,
                    _ => false,
                };
                old.is_some_and(|o| o.free)
                    || origins.iter().any(|o| {
                        pages[*o].purged
                            && (gone(pages[*o].id) || !reads(&pages[*o]))
                            && !had.contains(o)
                    })
            };
            let labels = [
                json!({}),
                json!({ "readable_by": ["alice"] }),
                json!({ "readable_by": ["group:g"] }),
                json!({ "visibility": "private" }),
                json!({ "visibility": "world" }),
                json!({ "visibility": "world", "readable_by": ["alice", "bob"] }),
                json!({ "access": "private" }),
                json!({ "confidentiality": "secret", "visibility": "world" }),
                json!({ "pinned_question": true }),
                json!({ "visibility": "world", "readable_by": [] }),
            ];
            let both_ways: [Change; 2] = match (what, one) {
                (0..=4, _) => {
                    let at = if step < 4 { slug(step) } else { slug(pick(5)) };
                    let old = pages.iter().find(|p| p.live && p.slug == at).cloned();
                    let kind = ["note", "atom", "concept", "question", "event"][pick(5)];
                    let mut front = labels[pick(labels.len())].clone();
                    // Half of the time it keeps an origin that it had, named in another way.
                    let had: Vec<String> = old
                        .iter()
                        .flat_map(|o| o.names().into_iter().chain(o.links.clone()))
                        .filter(|s| *s != at)
                        .collect();
                    let known: Vec<String> = pages
                        .iter()
                        .flat_map(|p| p.before.iter().chain([&p.slug]))
                        .filter(|s| **s != at)
                        .cloned()
                        .collect();
                    let mut origin = || {
                        let from = if pick(2) == 0 && !had.is_empty() {
                            &had
                        } else {
                            &known
                        };
                        if from.is_empty() {
                            "none".to_owned()
                        } else {
                            from[pick(from.len())].clone()
                        }
                    };
                    let (a, b, c, d, e, f) =
                        (origin(), origin(), origin(), origin(), origin(), origin());
                    if pick(3) == 0 {
                        front["source_slug"] = a.into();
                    }
                    match pick(6) {
                        0 => front["derived_from"] = json!([b]),
                        1 => front["derived_from"] = json!([format!("{b}.md"), c]),
                        _ => {}
                    }
                    if kind == "event" {
                        front["captured_via"] = "life-chronicle:meeting".into();
                        front["event"] = json!({ "depth": d });
                    }
                    if kind == "concept" {
                        front["synthesized_by"] = "cycle".into();
                    }
                    let links: Vec<String> = match pick(6) {
                        0 => vec![e],
                        1 if e != f => vec![e, f],
                        _ => vec![],
                    };
                    let text = format!("{seed} {step}");
                    let Change::PutPage {
                        page,
                        mut body,
                        chunks,
                        links: linked_as,
                        entries,
                        expected_revision,
                        at: when,
                    } = page(
                        &at,
                        kind,
                        front.clone(),
                        &links.iter().map(String::as_str).collect::<Vec<_>>(),
                    )
                    else {
                        unreachable!()
                    };
                    body.truth = text.clone();
                    let owner_only = saver.is_none() && pick(12) == 0;
                    let change = asked(Change::PutPage {
                        page: Page {
                            content_hash: text.clone(),
                            owner_only,
                            ..page
                        },
                        body,
                        chunks,
                        links: linked_as,
                        entries,
                        expected_revision,
                        at: when,
                    });
                    log.push(format!(
                        "{who} saves {at} as {kind} {front} from {links:?}{}",
                        if owner_only {
                            " for the owner only"
                        } else {
                            ""
                        }
                    ));
                    let read: Vec<bool> = callers
                        .iter()
                        .map(|(_, who)| {
                            old.as_ref().is_some_and(|o| {
                                twins[1]
                                    .store
                                    .snapshot()
                                    .unwrap()
                                    .read_page(who, o.id)
                                    .unwrap()
                                    .is_some()
                            })
                        })
                        .collect();
                    let Ok(answer) = twins[0].commit(&change, None) else {
                        log.push("  refused".into());
                        continue;
                    };
                    wrote.insert(text.clone(), *writer);
                    let id = answer["page"].as_u64().unwrap();
                    assert_eq!(number(&twins[1], &change), id);
                    // Saving a page again shows its older version to nobody who couldn't read the page before.
                    for ((name, who), _) in callers.iter().zip(read).filter(|(_, read)| !read) {
                        let Some(o) = &old else { break };
                        kept_out += 1;
                        if twins[1]
                            .store
                            .snapshot()
                            .unwrap()
                            .read_versions(who, id)
                            .unwrap()
                            .iter()
                            .any(|(_, v)| v.truth == o.text)
                        {
                            opened.push(format!("the older version {} of {at} (page {id}) opened to {name} when it was saved again, under settings {setting}\n  {}", o.text, log.join("\n  ")));
                        }
                    }
                    let linked: BTreeSet<usize> =
                        links.iter().flat_map(|n| called(&pages, n, id)).collect();
                    let mut new = P {
                        id,
                        slug: at.clone(),
                        before: old.as_ref().map_or(vec![], |o| o.before.clone()),
                        front,
                        text,
                        live: true,
                        writer,
                        links,
                        linked,
                        ..P::default()
                    };
                    let origins: BTreeSet<usize> = new
                        .names()
                        .iter()
                        .flat_map(|n| called(&pages, n, id))
                        .chain(new.linked.iter().copied())
                        .collect();
                    new.free = unknown(&pages, &origins, old.as_ref(), id);
                    new.shut = owner_only
                        || new.front["readable_by"] == json!([])
                        || old.as_ref().is_some_and(|o| o.shut)
                        || origins.iter().any(|o| pages[*o].shut);
                    new.once = old.as_ref().map_or(origins.clone(), |o| {
                        o.once.union(&origins).copied().collect()
                    });
                    if let Some(i) = pages.iter().position(|p| p.id == id) {
                        pages[i] = new;
                    } else {
                        pages.push(new);
                    }
                    continue;
                }
                (5..=7, _) => {
                    let i = pick(pages.len().max(1));
                    let Some(p) = pages.get_mut(i) else { continue };
                    log.push(format!("{who} purges {} (page {})", p.slug, p.id));
                    twins[0]
                        .commit(&asked(Change::PurgePage { page: p.id }), None)
                        .unwrap();
                    if p.live {
                        twins[1]
                            .commit(
                                &asked(Change::DeletePage {
                                    source: "s".into(),
                                    slug: p.slug.clone(),
                                    at: "t".into(),
                                }),
                                None,
                            )
                            .unwrap();
                    }
                    p.live = false;
                    p.purged = true;
                    continue;
                }
                (8, Some(i)) => {
                    let c = Change::DeletePage {
                        source: "s".into(),
                        slug: pages[i].slug.clone(),
                        at: "t".into(),
                    };
                    log.push(format!("{who} deletes {}", pages[i].slug));
                    pages[i].live = false;
                    [c.clone(), c]
                }
                (9, _) => {
                    let Some(i) = (0..pages.len()).find(|i| {
                        !pages[*i].live
                            && !pages[*i].purged
                            && !pages.iter().any(|p| p.live && p.slug == pages[*i].slug)
                    }) else {
                        continue;
                    };
                    log.push(format!(
                        "{who} restores {} (page {})",
                        pages[i].slug, pages[i].id
                    ));
                    pages[i].live = true;
                    let c = Change::RestorePage { page: pages[i].id };
                    [c.clone(), c]
                }
                (10, Some(i)) => {
                    let to = slug(pick(7));
                    let c = asked(if pick(3) == 0 {
                        Change::AddAlias {
                            source: "s".into(),
                            slug: pages[i].slug.clone(),
                            alias: to.clone(),
                        }
                    } else {
                        Change::Rename {
                            source: "s".into(),
                            from: pages[i].slug.clone(),
                            to: to.clone(),
                        }
                    });
                    // The second brain still has what the first has purged, so it refuses more names.
                    if twins[1].commit(&c, None).is_err() {
                        continue;
                    }
                    twins[0].commit(&c, None).unwrap();
                    let c = if let Change::By { change, .. } = c {
                        *change
                    } else {
                        c
                    };
                    if matches!(c, Change::AddAlias { .. }) {
                        log.push(format!("{} is also called {to}", pages[i].slug));
                        pages[i].before.push(to);
                        continue;
                    }
                    log.push(format!("{who} renames {} to {to}", pages[i].slug));
                    let was = std::mem::replace(&mut pages[i].slug, to);
                    pages[i].before.push(was);
                    continue;
                }
                (_, Some(i)) => {
                    // Restricts it, opens it up, or says something else of where it came from.
                    let old = pages[i].clone();
                    let known: Vec<String> = pages
                        .iter()
                        .flat_map(|p| p.before.iter().chain([&p.slug]))
                        .filter(|s| **s != old.slug)
                        .cloned()
                        .collect();
                    let other = if known.is_empty() {
                        "none".to_owned()
                    } else {
                        known[pick(known.len())].clone()
                    };
                    let fields = match pick(6) {
                        0 => json!({ "tags": [step] }),
                        1 => json!({ "readable_by": null, "visibility": "world" }),
                        2 => json!({ "readable_by": ["alice"] }),
                        3 => json!({ "visibility": "private" }),
                        4 => json!({ "derived_from": null, "source_slug": null }),
                        _ => json!({ "derived_from": [other] }),
                    };
                    log.push(format!("{who} sets {fields} on {}", old.slug));
                    let c = asked(Change::SetFields {
                        source: "s".into(),
                        slug: old.slug.clone(),
                        fields: fields.as_object().unwrap().clone(),
                    });
                    for e in &twins {
                        e.commit(&c, None).unwrap();
                    }
                    let mut new = old.clone();
                    for (k, v) in fields.as_object().unwrap() {
                        if v.is_null() {
                            new.front.as_object_mut().unwrap().remove(k);
                        } else {
                            new.front[k] = v.clone();
                        }
                    }
                    let origins: BTreeSet<usize> = new
                        .names()
                        .iter()
                        .flat_map(|n| called(&pages, n, old.id))
                        .chain(new.linked.iter().copied())
                        .collect();
                    new.free = unknown(&pages, &origins, Some(&old), old.id);
                    new.shut |= origins.iter().any(|o| pages[*o].shut);
                    new.once.extend(origins);
                    if saver.is_some() && *writer != old.writer {
                        new.writer = "";
                    }
                    pages[i] = new;
                    continue;
                }
                _ => continue,
            };
            for (e, c) in twins.iter().zip(both_ways) {
                e.commit(&asked(c), None).unwrap();
            }
        }
        // A page made from one that is free, or from what that was made from, is free too.
        for _ in 0..2 {
            let free: Vec<String> = pages
                .iter()
                .filter(|p| p.free)
                .flat_map(|p| p.before.iter().chain([&p.slug]))
                .cloned()
                .collect();
            for p in &mut pages {
                p.free |= p.names().iter().chain(&p.links).any(|n| free.contains(n));
            }
        }
        // Its older versions were made from what it named then.
        let free: BTreeSet<usize> = (0..pages.len()).filter(|i| pages[*i].free).collect();
        for p in &mut pages {
            p.once_free = !p.once.is_disjoint(&free);
        }
        all.extend(pages.into_iter().filter(|p| p.live).map(|p| (seed, p)));
        told.push(log);
    }
    let mut bits = vec![[0_u32; 2]; all.len()];
    let (mut versions, mut old_reads) = (0, 0);
    let tale = |seed: &u64| told[(seed - from) as usize].join("\n  ");
    for s in 0..4 {
        for (t, e) in twins.iter().enumerate() {
            e.commit(&chain::settings(s), None).unwrap();
            for (c, (_, who)) in callers.iter().enumerate() {
                let set = e.store.newest().readable(who).unwrap();
                for (i, (_, p)) in all.iter().enumerate() {
                    bits[i][t] |= u32::from(set.contains(p.id as u32)) << (s * callers.len() + c);
                }
            }
        }
        let views = twins.each_ref().map(|e| e.store.snapshot().unwrap());
        for (c, (name, who)) in callers.iter().enumerate() {
            for (i, (seed, p)) in all
                .iter()
                .enumerate()
                .filter(|(_, (_, p))| !p.free && !p.once_free)
            {
                if bits[i][0] & 1 << (s * callers.len() + c) == 0 {
                    continue;
                }
                let [purged, deleted] = views.each_ref().map(|v| {
                    v.read_versions(who, p.id)
                        .unwrap()
                        .into_iter()
                        .map(|(_, v)| v.truth)
                        .collect::<BTreeSet<String>>()
                });
                versions += purged.len();
                // Whoever wrote a text may read it again, also where the other brain is stricter.
                for v in purged
                    .difference(&deleted)
                    .filter(|v| wrote[*v].is_empty() || !name.starts_with(wrote[*v]))
                {
                    opened.push(format!("the older version {v} of {} (page {}) opened to {name} under settings {s}\n  {}", p.slug, p.id, tale(seed)));
                }
            }
            for (seed, [purged, deleted], then) in &olds {
                for (id, writer) in then {
                    let Some((_, p)) = all
                        .iter()
                        .find(|(s, p)| s == seed && p.id == *id && !p.free && !p.once_free)
                    else {
                        continue;
                    };
                    if purged.read_page(who, *id).unwrap().is_none() {
                        continue;
                    }
                    old_reads += 1;
                    if deleted.read_page(who, *id).unwrap().is_none()
                        && (writer.is_empty() || !name.starts_with(writer))
                    {
                        opened.push(format!("{} (page {id}) opened in an older snapshot to {name} under settings {s}\n  {}", p.slug, tale(seed)));
                    }
                }
            }
        }
    }
    drop(olds);
    let (mut same, mut closed, mut free) = (0, 0, 0);
    for ((seed, p), [purged, deleted]) in all.iter().zip(bits) {
        if p.free {
            free += 1;
            continue;
        }
        let own: u32 = (0..4 * callers.len())
            .filter(|b| !p.writer.is_empty() && callers[b % callers.len()].0.starts_with(p.writer))
            .map(|b| 1 << b)
            .sum();
        if purged & !deleted & !own != 0 {
            opened.push(format!(
                "{} (page {}) opened to {:?}\n  {}",
                p.slug,
                p.id,
                names(purged & !deleted & !own),
                tale(seed)
            ));
        }
        if purged == deleted {
            same += 1;
        } else {
            closed += 1;
        }
    }
    println!(
        "{seeds} pairs of brains: {same} pages with the same readers, {closed} with fewer, {free} that nothing is known about; {versions} older versions and {old_reads} pages in older snapshots read; {} opened",
        opened.len()
    );
    assert!(
        opened.is_empty(),
        "{}",
        opened.iter().min_by_key(|w| w.len()).unwrap()
    );
    assert!(
        same > seeds as usize / 2
            && closed > 0
            && versions > seeds as usize
            && old_reads > 50
            && kept_out > seeds as usize
    );

    // A new start changes nothing. More purges close pages and open none, and neither does a backup from before them.
    let sets = |e: &Engine| -> Vec<BTreeSet<u32>> {
        [3, 0]
            .into_iter()
            .flat_map(|s| {
                e.commit(&chain::settings(s), None).unwrap();
                callers
                    .iter()
                    .map(|(_, who)| e.store.newest().readable(who).unwrap().iter().collect())
                    .collect::<Vec<_>>()
            })
            .collect()
    };
    let before = sets(&twins[0]);
    for (e, d) in twins.iter_mut().zip(&folders) {
        let was = sets(e);
        let old = std::mem::replace(e, brain(&dir("twin-none")));
        drop(old);
        *e = open(d);
        assert_eq!(sets(e), was, "after a new start");
    }
    let [purged, _] = twins;
    let copies = dir("twin-copies");
    for folder in ["keys", "rows"] {
        std::fs::create_dir_all(copies.join(folder)).unwrap();
    }
    purged
        .store
        .add_key_copy(&copies.join("keys/keys.bin"))
        .unwrap();
    let old = purged.store.backup(&copies.join("rows/old.redb")).unwrap();
    let last = all.iter().map(|p| p.1.id).max().unwrap() + 20;
    let more = |now: Vec<BTreeSet<u32>>, how: &str| {
        for (i, (now, was)) in now.iter().zip(&before).enumerate() {
            let new: Vec<_> = now.difference(was).collect();
            assert!(
                new.is_empty(),
                "{how} opened {new:?} to {}",
                callers[i % callers.len()].0
            );
        }
    };
    for p in (1..=last).filter(|p| p.wrapping_mul(0x9e37_79b9) >> 7 & 3 == 0) {
        purge(&purged, p);
    }
    more(sets(&purged), "purges");
    let new = purged.store.backup(&copies.join("rows/new.redb")).unwrap();
    let at = dir("twin-restored");
    restore(&old.rows, &new.keys[0], &at).unwrap();
    let restored = open(&at);
    more(sets(&restored), "a restored backup");
    drop(restored);
    // With the last page, every record goes.
    assert!(records(&purged).len() > seeds as usize / 20);
    for p in 1..=last {
        purge(&purged, p);
    }
    assert_eq!(records(&purged).len(), 0);
    drop(purged);
    for d in folders.iter().chain([&copies, &at]) {
        std::fs::remove_dir_all(d).unwrap();
    }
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
