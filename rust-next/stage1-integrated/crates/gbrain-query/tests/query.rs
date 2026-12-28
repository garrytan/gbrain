use common::*;
use gbrain_query::gate::Gate;
use gbrain_query::{Answer, Ask, Mode, Search, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Change, Source};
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
            "projects/picker",
            "meetings/safety",
            "notes/lunch"
        ]
    );
    assert_eq!(
        (both.mode, both.finished, both.degraded.len()),
        (Mode::Hybrid, true, 0)
    );
    // By meaning from 0 for lunch (0.05) to 1 for the picker (0.9). By words 1 for the arm. Safety has one word of two.
    let by_meaning = |share: f64| (share - 0.05) / (0.9 - 0.05);
    let words = b.ask("bob", "robot arm", Mode::Keyword).results[1].votes[0].score / both.results[0].votes[1].score;
    let most = 1.0 + by_meaning(0.8);
    let part = both.results[2].score * most - by_meaning(0.3);
    let half = part / words;
    assert!((0.3..0.5).contains(&half), "{half}");
    let scores: Vec<f64> = both.results.iter().map(|r| r.score).collect();
    for (score, sum) in scores.iter().zip([most, 1.0, by_meaning(0.3) + part, 0.0]) {
        assert!((score - sum / most).abs() < 1e-4, "{scores:?}");
    }
}

/// Ordinary words, and only all of them together say which note is meant. The short ones have most of them, and more often.
#[test]
fn a_long_passage_with_all_the_words_comes_before_short_ones_with_most() {
    let b = Brain::new();
    let talk = "Somebody left the big lamp on again, so take care before the lunch break. We talked about the old printer room for a while. ".repeat(6);
    let long = format!("{talk}For the spring fair in Varn we ordered 40 teal chairs. {talk}");
    let (chunks, short) = ([long.as_str()], ["We ordered chairs. Teal chairs, chairs for the fair.", "The spring fair in Varn: chairs, chairs, chairs."]);
    b.put(New::page("notes/round-up", "Round-up", &chunks).near(&[toward(0.5, 1)]));
    let slugs_of: Vec<String> = (0..20).map(|i| format!("notes/short-{i:02}")).collect();
    for (i, slug) in slugs_of.iter().enumerate() {
        b.put(New::page(slug, "Short", &short[i % 2..=i % 2]).near(&[toward(0.5, 2)]));
    }
    for mode in [Mode::Hybrid, Mode::Keyword] {
        assert_eq!(slugs(&b.ask("bob", "teal chairs ordered spring fair Varn", mode))[0], "notes/round-up", "{mode:?}");
    }
}

/// What a page is about often stands only in its title.
#[test]
fn a_passage_is_found_by_its_words_and_those_of_its_title_together() {
    let b = Brain::new();
    b.put(New::page("notes/boat", "Kestrel boat", &["We went out twice.", "The hull was painted in May."]));
    b.put(New::page("notes/kestrel", "Birds", &["A kestrel, a kestrel."]));
    b.put(New::page("notes/hull", "Repairs", &["Hull painted, hull painted."]));
    let a = b.ask("bob", "Kestrel hull painted", Mode::Keyword);
    assert_eq!((slugs(&a)[0], a.results[0].citation.chunk), ("notes/boat", 1));
}

/// Long passages have a few of the question's words by chance, and a list of nearest pages is full even if none is near.
#[test]
fn what_is_best_in_one_list_stays_ahead_of_what_is_poor_in_both() {
    let b = Brain::new();
    let long = "We talked about the old printer room for a while, and somebody left the big lamp on again, so take care before the lunch break. ".repeat(6);
    let slugs_of: Vec<String> = (0..30).map(|i| format!("notes/long-{i:02}")).collect();
    let long = [long.as_str()];
    for (i, slug) in slugs_of.iter().enumerate() {
        b.put(New::page(slug, "Minutes", &long).near(&[toward(0.5 - 0.005 * i as f32, 1)]));
    }
    b.put(New::page("notes/hall", "Hall", &["A toddler group rents it every weekday until noon."]).near(&[toward(0.8, 2)]));
    b.put(New::page("notes/lathe", "Lathe", &["The Ruwark lathe takes a belt of 90 cm."]).near(&[toward(0.1, 3)]));
    // By meaning: every long page has "big", "room" and "lunch". The right one has none of the words.
    assert_eq!(slugs(&b.ask("bob", "Why can't we use the big room before lunch?", Mode::Hybrid))[0], "notes/hall");
    // By words: the right page is last by meaning, says "takes", and has no "exactly".
    let a = b.ask("bob", "What belts does the Ruwark lathe take exactly?", Mode::Hybrid);
    assert_eq!(slugs(&a)[..2], ["notes/hall", "notes/lathe"]);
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
fn a_private_page_hides_what_would_have_come_first() {
    let b = Brain::new();
    four(&b);
    let round = b.put(best("private/round"));
    b.hide("private/");
    b.put(best("open/round").private());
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
    b.commit(Change::LiftPrivate { number: round.into() });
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
    among.hide("private/");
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
        .private(),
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
        ("its source taken away", |b, _| b.grant("bob", &["s"])),
        ("its source kept for the owner", |b, _| {
            b.commit(Change::PutSource(Source { id: "t".into(), owner_only: true, ..Source::default() }));
        }),
        ("made private", |b, _| {
            b.commit(Change::SetFields { source: "t".into(), slug: "round/a".into(), fields: [("visibility".to_owned(), json!("private"))].into_iter().collect() });
        }),
        ("deleted", |b, _| {
            b.commit(Change::DeletePage {
                source: "t".into(),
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
            b.commit(Change::PutSource(Source { id: "t".into(), ..Source::default() }));
            let clean = b.ask("bob", "robot arm", Mode::Hybrid);
            let page = b.put(best("round/a").source("t"));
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
    let private = b.put(best("b/private"));
    let purged = b.put(best("c/purged"));
    let edited = b.put(best("d/edited"));
    let (old, older) = (b.engine.store.snapshot().unwrap(), b.engine.store.snapshot().unwrap());
    let (gate, before) = (Gate::new(&b.engine.store, &bob).unwrap(), Gate::new(&b.engine.store, &bob).unwrap());
    b.hide("b/");
    b.commit(Change::PurgePage {
        page: purged.into(),
    });
    b.put(New::page("d/edited", "Other", &["other text"]));

    // One gate was made before the changes, one after them from the old snapshot.
    for gate in [gate, Gate::at(&b.engine.store, old, &bob).unwrap()] {
        for (page, readable) in [
            (open, true),
            (private, false),
            (purged, false),
            (edited, true),
        ] {
            assert_eq!(gate.page(page).unwrap().is_some(), readable);
            assert_eq!(gate.body(page).unwrap().is_some(), readable);
            assert_eq!(!gate.passages(page).unwrap().is_empty(), readable);
        }
        // It gave the old text of a page that has another one now.
        assert_eq!(gate.unchanged().unwrap(), None);
    }
    // A gate that admitted a page which is closed now is of no use, whatever was read. One made since is.
    assert_eq!(before.unchanged().unwrap(), None);
    let since = Gate::at(&b.engine.store, older, &bob).unwrap();
    since.page(open).unwrap();
    assert!(since.unchanged().unwrap().is_some());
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
                .search_text("robot arm", &only, 5)
                .unwrap()
                .hits
                .len(),
            b.indexes
                .search_vectors("chunks", &toward(1.0, 1), &only, 5)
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
    b.set("a", "visibility", json!("private"));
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
    let of = gbrain_search::Of { brain: 1, made: 1 };
    let unchecked = gbrain_search::Indexes::open(&dir, of, &[("chunks", DIMS)]).unwrap();
    let a = Search::new(&b.engine.store, &unchecked)
        .query(&Caller::member("bob"), &ask("robot arm", Mode::Keyword))
        .unwrap();
    assert!(!a.finished && a.degraded[0].reason == "index_not_checked");
    std::fs::remove_dir_all(&dir).unwrap();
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
