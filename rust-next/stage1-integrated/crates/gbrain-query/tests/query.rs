use common::*;
use gbrain_query::gate::Gate;
use gbrain_query::{Answer, Ask, Mode, Search, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::Change;
use gbrain_records::store::Error;
use gbrain_search::Pages;
use serde_json::json;
use std::cell::Cell;

mod common;

const MODES: [Mode; 3] = [Mode::Vector, Mode::Keyword, Mode::Hybrid];

/// Four open pages. "robot arm" by its words: arm, meeting. By its embedding: picker, arm, meeting, lunch.
fn four(b: &Brain) {
    b.put(
        New::page(
            "projects/arm",
            "Gripper notes",
            &["acme-example builds a warehouse robot arm with a soft gripper."],
        )
        .near(&[toward(0.8, 1)]),
    );
    b.put(
        New::page(
            "projects/picker",
            "Picker",
            &["The picking machine lifts boxes all night."],
        )
        .near(&[toward(0.9, 2)]),
    );
    b.put(
        New::page(
            "meetings/safety",
            "Safety",
            &["alice-example asked who signs off robot tests."],
        )
        .near(&[toward(0.3, 3)]),
    );
    b.put(
        New::page("notes/lunch", "Lunch", &["bob-example prefers noodles."])
            .near(&[toward(0.05, 4)]),
    );
}
/// Beats all of them, by words and by embedding.
fn best(slug: &str) -> New<'_> {
    New::page(
        slug,
        "Robot arm",
        &["Robot arm robot arm: fund-a leads the robot arm round."],
    )
    .near(&[toward(0.99, 5)])
}
/// All a caller gets to see.
fn seen(a: &Answer) -> String {
    serde_json::to_string_pretty(a).unwrap()
}

#[test]
fn a_page_found_by_words_and_by_meaning_comes_first() {
    let b = Brain::new();
    four(&b);
    assert_eq!(
        slugs(&b.ask("bob", "robot arm", Mode::Keyword)),
        ["projects/arm", "meetings/safety"]
    );
    assert_eq!(
        slugs(&b.ask("bob", "robot arm", Mode::Vector)),
        [
            "projects/picker",
            "projects/arm",
            "meetings/safety",
            "notes/lunch"
        ]
    );
    let both = b.ask("bob", "robot arm", Mode::Hybrid);
    assert_eq!(
        slugs(&both),
        [
            "projects/arm",
            "meetings/safety",
            "projects/picker",
            "notes/lunch"
        ]
    );
    assert_eq!(
        (both.mode, both.finished, both.degraded.len()),
        (Mode::Hybrid, true, 0)
    );
    let most = 1.0 / 61.0 + 1.0 / 60.0;
    let scores: Vec<f64> = both.results.iter().map(|r| r.score).collect();
    for (score, sum) in scores
        .iter()
        .zip([most, 1.0 / 62.0 + 1.0 / 61.0, 1.0 / 60.0, 1.0 / 63.0])
    {
        assert!((score - sum / most).abs() < 1e-12, "{scores:?}");
    }
}

#[test]
fn each_result_cites_the_bytes_of_its_page() {
    let b = Brain::new();
    b.put(
        New::page(
            "notes/long",
            "Long",
            &["Première partie.", "The robot arm ships in May.", "Fin."],
        )
        .near(&[toward(0.1, 1), toward(0.9, 1), toward(0.2, 1)]),
    );
    let a = b.ask("bob", "robot arm", Mode::Hybrid);
    assert_eq!(a.results.len(), 1);
    let c = &a.results[0].citation;
    let gate = Caller::member("bob");
    let gate = Gate::new(&b.engine.store, &gate).unwrap();
    let body = gate.body(c.page).unwrap().unwrap();
    assert_eq!((c.chunk, c.part.as_deref()), (1, Some("truth")));
    assert_eq!(
        &body.truth[c.bytes.clone().unwrap()],
        "The robot arm ships in May."
    );
    let page = gate.page(c.page).unwrap().unwrap();
    assert_eq!(
        (&c.revision, &c.content_hash, c.text_lsn),
        (&page.revision, &page.content_hash, page.text_lsn)
    );
}

#[test]
fn two_passages_of_a_page_both_count_but_not_the_same_one_twice() {
    let b = Brain::new();
    let words = "robot arm robot arm";
    b.put(
        New::page("notes/two", "Two", &[words, "The gripper is soft."])
            .near(&[toward(0.1, 1), toward(0.9, 1)]),
    );
    b.put(
        New::page("notes/same", "Same", &[words, "arm robot arm robot"])
            .near(&[toward(0.1, 1), toward(0.8, 1)]),
    );
    let a = b.ask("bob", "robot arm", Mode::Hybrid);
    let got: Vec<_> = a
        .results
        .iter()
        .map(|r| (r.citation.slug.as_str(), r.citation.chunk))
        .collect();
    assert_eq!(
        got.iter().filter(|g| g.0 == "notes/two").count(),
        2,
        "{got:?}"
    );
    assert_eq!(
        got.iter().filter(|g| g.0 == "notes/same").count(),
        1,
        "{got:?}"
    );
}

#[test]
fn a_title_finds_its_page_and_says_so() {
    let b = Brain::new();
    four(&b);
    let a = b.ask("bob", "gripper notes", Mode::Keyword);
    assert_eq!(slugs(&a), ["projects/arm"]);
    assert!(a.results[0].title_matched);
    assert!(!b.ask("bob", "warehouse", Mode::Keyword).results[0].title_matched);
}

#[test]
fn a_folder_rule_hides_what_would_have_come_first() {
    let b = Brain::new();
    four(&b);
    b.put(best("private/round"));
    b.rule("private/", &["alice"]);
    b.put(best("open/round").readers(&["alice"]));
    for mode in MODES {
        assert!(
            b.ask("alice", "robot arm", mode).results[0]
                .citation
                .slug
                .ends_with("/round")
        );
        for who in ["bob", "nobody"] {
            assert!(
                slugs(&b.ask(who, "robot arm", mode))
                    .iter()
                    .all(|s| !s.ends_with("/round")),
                "{who} {mode:?}"
            );
        }
    }
    b.rule("private/", &["alice", "bob"]);
    assert_eq!(
        b.ask("bob", "robot arm", Mode::Hybrid).results[0]
            .citation
            .slug,
        "private/round"
    );
}

/// The same pages, with and without hidden ones: everything the caller gets is the same, to the last digit.
#[test]
fn a_hidden_page_changes_nothing_a_caller_can_see() {
    let alone = Brain::new();
    four(&alone);
    let among = Brain::new();
    among.rule("private/", &["alice"]);
    let mut slug = 0..;
    let mut hide = |n: usize| {
        for _ in 0..n {
            among.put(best(&format!("private/{}", slug.next().unwrap())));
        }
    };
    hide(1);
    among.put(
        New::page(
            "projects/arm",
            "Gripper notes",
            &["An older text about a robot arm."],
        )
        .readers(&["alice"]),
    );
    four(&among);
    hide(300);
    let more = "robot arm ".repeat(400);
    among.put(New::page("private/long", "Robot", &[&more, &more]));
    among
        .put(New::page("private/held", "Robot arm", &["robot arm"]).field("quarantine", json!({})));
    // Its embeddings are missing, and one page's index entry is behind: neither is bob's to know.
    let new = best("private/0");
    among.save(&New {
        chunks: &["robot arm, changed"],
        ..new
    });

    for mode in MODES {
        for limit in [1, 2, 10] {
            for vector in [true, false] {
                let ask = Ask {
                    limit,
                    vector: ask("", mode).vector.filter(|_| vector),
                    ..ask("robot arm", mode)
                };
                let get =
                    |b: &Brain| seen(&b.search().query(&Caller::member("bob"), &ask).unwrap());
                assert_eq!(
                    get(&alone),
                    get(&among),
                    "{mode:?}, limit {limit}, with a question embedding: {vector}"
                );
            }
        }
    }
}

#[test]
fn pages_that_are_never_results_take_no_place() {
    let b = Brain::new();
    four(&b);
    let before = seen(&b.ask("local", "robot arm", Mode::Vector));
    for i in 0..400 {
        b.put(best(&format!("held/{i}")).field(
            if i % 2 == 0 {
                "quarantine"
            } else {
                "pinned_question"
            },
            json!({}),
        ));
    }
    assert_eq!(before, seen(&b.ask("local", "robot arm", Mode::Vector)));
}

/// Runs a question for bob and makes one change inside it, once.
fn during(b: &Brain, step: Step, change: impl Fn()) -> Answer {
    let done = Cell::new(false);
    let watch = |s| {
        if s == step && !done.replace(true) {
            change();
        }
    };
    let search = Search {
        watch: Some(&watch),
        ..b.search()
    };
    let a = search
        .query(&Caller::member("bob"), &ask("robot arm", Mode::Hybrid))
        .unwrap();
    assert!(done.get());
    a
}

#[test]
fn what_is_closed_or_purged_during_a_question_is_not_in_its_answer() {
    type Closing = fn(&Brain, u32);
    let ways: [(&str, Closing); 6] = [
        ("a folder rule", |b, _| b.rule("round/", &["alice"])),
        ("its readers", |b, _| {
            b.set("round/a", "readable_by", json!(["alice"]))
        }),
        ("made private", |b, _| {
            b.set("round/a", "visibility", json!("private"))
        }),
        ("deleted", |b, _| {
            b.commit(Change::DeletePage {
                source: "s".into(),
                slug: "round/a".into(),
                at: "t".into(),
            });
        }),
        ("purged, and the indexes don't know yet", |b, page| {
            b.commit(Change::PurgePage { page: page.into() });
        }),
        ("purged", |b, page| {
            b.commit(Change::PurgePage { page: page.into() });
            b.indexes.purge(&[page]).unwrap();
        }),
    ];
    for (name, close) in ways {
        for step in [Step::Admitted, Step::Read] {
            let b = Brain::new();
            four(&b);
            let clean = b.ask("bob", "robot arm", Mode::Hybrid);
            let page = b.put(best("round/a"));
            assert_eq!(
                b.ask("bob", "robot arm", Mode::Hybrid).results[0]
                    .citation
                    .page,
                page
            );
            let a = during(&b, step, || close(&b, page));
            assert_eq!(slugs(&a), slugs(&clean), "{name}, at {step:?}");
            assert_eq!(
                seen(&a),
                seen(&b.ask("bob", "robot arm", Mode::Hybrid)),
                "{name}, at {step:?}: it left a trace"
            );
        }
    }
}

#[test]
fn an_edit_during_a_question_never_leaves_the_old_text() {
    let b = Brain::new();
    four(&b);
    b.put(best("round/a"));
    let a = during(&b, Step::Read, || {
        b.put(
            New::page(
                "round/a",
                "Robot arm",
                &["The robot arm round was called off."],
            )
            .near(&[toward(0.99, 5)]),
        );
    });
    assert_eq!(a.results[0].text, "The robot arm round was called off.");
    assert!(a.finished);
}

#[test]
fn a_question_that_never_gets_a_quiet_moment_says_that_it_is_incomplete() {
    let b = Brain::new();
    four(&b);
    let n = Cell::new(0);
    let watch = |s| {
        if s == Step::Read {
            n.set(n.get() + 1);
            let text = format!("robot arm {}", n.get());
            b.put(New::page("projects/arm", "Gripper notes", &[&text]).near(&[toward(0.8, 1)]));
        }
    };
    let search = Search {
        watch: Some(&watch),
        ..b.search()
    };
    let a = search
        .query(&Caller::member("bob"), &ask("robot arm", Mode::Hybrid))
        .unwrap();
    assert!(
        !a.finished
            && a.degraded
                .iter()
                .any(|d| d.reason == "changed_during_query")
    );
    assert!(!slugs(&a).contains(&"projects/arm"));
}

#[test]
fn an_older_snapshot_gives_nothing_closed_since() {
    let b = Brain::new();
    let bob = Caller::member("bob");
    let open = b.put(best("a/open"));
    let ruled = b.put(best("b/ruled"));
    let purged = b.put(best("c/purged"));
    let edited = b.put(best("d/edited"));
    let old = b.engine.store.snapshot().unwrap();
    let gate = Gate::new(&b.engine.store, &bob).unwrap();
    let all: Vec<(u32, u64)> = [open, ruled, purged, edited]
        .map(|p| (p, b.page(p).text_lsn))
        .into();
    b.rule("b/", &["alice"]);
    b.commit(Change::PurgePage {
        page: purged.into(),
    });
    b.put(New::page("d/edited", "Other", &["other text"]));

    // One gate was made before the changes, one after them from the old snapshot.
    for gate in [gate, Gate::at(&b.engine.store, old, &bob).unwrap()] {
        for (page, readable) in [
            (open, true),
            (ruled, false),
            (purged, false),
            (edited, true),
        ] {
            assert_eq!(gate.page(page).unwrap().is_some(), readable);
            assert_eq!(gate.body(page).unwrap().is_some(), readable);
            assert_eq!(!gate.chunks(page).unwrap().is_empty(), readable);
        }
        let still: Vec<u32> = gate
            .still(&all.iter().map(|a| a.0).collect())
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(still, [open, edited]);
        let out = gate.deliver(all.clone(), |row| vec![*row]).unwrap();
        assert_eq!((out.rows, out.dropped), (vec![all[0]], 3));
        // A row that came through a closed page goes with it, whatever it cites.
        let out = gate
            .deliver(vec![[all[0], all[1]], [all[0], all[0]]], |row| row.to_vec())
            .unwrap();
        assert_eq!((out.rows.len(), out.dropped), (1, 1));
    }
}

#[test]
fn a_purge_leaves_the_page_in_neither_index() {
    let b = Brain::new();
    four(&b);
    let page = b.put(best("round/a"));
    let only: Pages = [page].into_iter().collect();
    let find = || {
        (
            b.indexes
                .search_text("robot arm", Some(&only), 5)
                .unwrap()
                .hits
                .len(),
            b.indexes
                .search_vectors("chunks", &toward(1.0, 1), Some(&only), 5)
                .unwrap()
                .hits
                .len(),
        )
    };
    assert!(find().0 > 0 && find().1 > 0);
    b.commit(Change::PurgePage { page: page.into() });
    for who in ["bob", "alice", "local"] {
        assert!(!slugs(&b.ask(who, "robot arm", Mode::Hybrid)).contains(&"round/a"));
    }
    b.indexes.purge(&[page]).unwrap();
    assert_eq!(find(), (0, 0));
}

/// Whatever keeps vector search from running, the answer isn't called hybrid.
#[test]
fn without_a_usable_vector_side_the_answer_says_so() {
    let b = Brain::new();
    four(&b);
    let keyword = slugs(&b.ask("bob", "robot arm", Mode::Keyword)).join(" ");
    let hybrid = || ask("robot arm", Mode::Hybrid);
    let cases = [
        (
            Ask {
                vector: None,
                ..hybrid()
            },
            "embed_unavailable",
            "no_provider",
        ),
        (
            Ask {
                vector: None,
                vector_missing: Some("timeout".into()),
                ..hybrid()
            },
            "embed_unavailable",
            "timeout",
        ),
        (
            Ask {
                vector: Some(vec![1.0; 3]),
                ..hybrid()
            },
            "vector_arm_failed",
            "wrong_query_vector",
        ),
        (
            Ask {
                vector: Some(vec![0.0; DIMS]),
                ..hybrid()
            },
            "vector_arm_failed",
            "wrong_query_vector",
        ),
        (
            Ask {
                column: "other".into(),
                ..hybrid()
            },
            "vector_arm_failed",
            "no_such_column",
        ),
    ];
    for (ask, stage, reason) in cases {
        let a = b.search().query(&Caller::member("bob"), &ask).unwrap();
        assert_eq!(
            (a.mode, a.asked, a.finished),
            (Mode::Keyword, Mode::Hybrid, false),
            "{reason}"
        );
        assert_eq!(
            a.degraded
                .iter()
                .map(|d| (d.stage, d.reason.as_str()))
                .collect::<Vec<_>>(),
            [(stage, reason)]
        );
        assert_eq!(slugs(&a).join(" "), keyword);
        let a = b
            .search()
            .query(
                &Caller::member("bob"),
                &Ask {
                    mode: Mode::Vector,
                    ..ask
                },
            )
            .unwrap();
        assert_eq!(
            (a.mode, a.results.len(), a.finished),
            (Mode::None, 0, false),
            "{reason}"
        );
    }
}

#[test]
fn missing_embeddings_are_told_to_those_who_can_read_the_pages() {
    let b = Brain::new();
    b.put(New::page("a", "Arm", &["robot arm"]));
    let a = b.ask("bob", "robot arm", Mode::Hybrid);
    assert_eq!(
        (a.mode, a.finished, a.degraded[0].reason.as_str()),
        (Mode::Keyword, false, "no_embeddings")
    );
    b.put(best("b"));
    let a = b.ask("bob", "robot arm", Mode::Hybrid);
    assert_eq!(
        (a.mode, a.finished, a.degraded[0].reason.as_str()),
        (Mode::Hybrid, false, "embeddings_missing")
    );
    b.set("a", "readable_by", json!(["alice"]));
    assert!(b.ask("bob", "robot arm", Mode::Hybrid).finished);
    assert!(!b.ask("alice", "robot arm", Mode::Hybrid).finished);
}

#[test]
fn an_index_that_is_behind_or_unchecked_is_not_complete() {
    let b = Brain::new();
    four(&b);
    let new = New::page("projects/arm", "Gripper notes", &["A new text."]);
    b.save(&new);
    let a = b.ask("bob", "robot arm", Mode::Hybrid);
    assert!(!a.finished && a.degraded.iter().any(|d| d.reason == "index_behind"));
    assert!(!slugs(&a).contains(&"projects/arm"));

    let dir = std::env::temp_dir().join(format!("gbrain-query-unchecked-{}", std::process::id()));
    let unchecked = gbrain_search::Indexes::open(&dir, 1, &[("chunks", DIMS)]).unwrap();
    let a = Search::new(&b.engine.store, &unchecked)
        .query(&Caller::member("bob"), &ask("robot arm", Mode::Keyword))
        .unwrap();
    assert!(!a.finished && a.degraded[0].reason == "index_not_checked");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_passage_with_a_private_block_stays_with_the_owner_of_the_machine() {
    let b = Brain::new();
    four(&b);
    b.put(
        New::page(
            "notes/facts",
            "Facts",
            &["<!--- gbrain:facts:begin -->\nrobot arm salary\n<!--- gbrain:facts:end -->"],
        )
        .near(&[toward(0.99, 5)]),
    );
    assert_eq!(
        b.ask("local", "robot arm", Mode::Hybrid).results[0]
            .citation
            .slug,
        "notes/facts"
    );
    assert!(!slugs(&b.ask("bob", "robot arm", Mode::Hybrid)).contains(&"notes/facts"));
}

#[test]
fn a_limit_out_of_range_is_refused() {
    let b = Brain::new();
    for limit in [0, 101] {
        let ask = Ask {
            limit,
            ..ask("robot", Mode::Hybrid)
        };
        assert!(matches!(
            b.search().query(&Caller::local(), &ask),
            Err(Error::Refused(_))
        ));
    }
}

#[test]
fn pages_follow_each_other_without_gaps() {
    let b = Brain::new();
    for i in 0..130 {
        let share = 0.99 - i as f32 * 0.005;
        b.put(
            New::page(&format!("p/{i}"), "Page", &[&format!("robot arm {i}")])
                .near(&[toward(share, 1 + i % 7)]),
        );
    }
    let all = b
        .search()
        .query(
            &Caller::member("bob"),
            &Ask {
                limit: 100,
                ..ask("robot arm", Mode::Vector)
            },
        )
        .unwrap();
    let mut paged = Vec::new();
    for offset in (0..100).step_by(20) {
        let a = b
            .search()
            .query(
                &Caller::member("bob"),
                &Ask {
                    limit: 20,
                    offset,
                    ..ask("robot arm", Mode::Vector)
                },
            )
            .unwrap();
        paged.extend(slugs(&a).into_iter().map(str::to_owned));
    }
    assert_eq!(slugs(&all), paged);
}
