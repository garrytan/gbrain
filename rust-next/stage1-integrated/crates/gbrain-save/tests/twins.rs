//! Two pages that look the same to Bob, and one of them has lines that he can't read. Whatever he does, he hears the same about both, and the lines stay.

mod common;

use common::{Test, local, member, with};
use gbrain_save::commands::Who;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const HEAD: &str = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n";

fn row(n: &str, claim: &str, visibility: &str) -> String {
    format!("| {n} | {claim} | fact | 1.0 | {visibility} | medium |  |  | chat |  |\n")
}
fn page(rows: &str) -> String {
    let table = if rows.is_empty() {
        String::new()
    } else {
        format!(
            "## Facts\n\n<!--- gbrain:facts:begin -->\n\n{HEAD}{rows}<!--- gbrain:facts:end -->\n\n"
        )
    };
    format!("---\ntitle: P\ntrust_tier: agent_written\n---\nintro\n\n{table}## End\n\nend\n")
}
/// What he hears, without what is another for every page and every save.
fn heard(b: &Test, who: &Who, slug: &str, name: &str, params: &Value) -> String {
    let asked = with(params, json!({ "slug": slug, "source_id": "team" }));
    let said = match b.ask(who, name, asked) {
        Ok(mut v) => {
            v["persistence"]["git_commit"] = Value::Null;
            v.to_string()
        }
        Err(e) => format!("{e:?}"),
    };
    said.replace(slug, "PAGE")
}

#[test]
fn whoever_cannot_read_a_line_hears_the_same_as_if_it_was_not_there() {
    let open = row("1", "tea", "world") + &row("2", "coffee", "world");
    let some =
        row("1", "tea", "world") + &row("2", "payroll", "private") + &row("3", "coffee", "world");
    let cases = [
        ("some", some, open),
        ("all", row("1", "payroll", "private"), String::new()),
        ("odd", row("x", "payroll", "private"), String::new()),
        ("slip", row("1", "payroll", "secret"), String::new()),
    ];
    for (n, (case, hers, his)) in cases.into_iter().enumerate() {
        let b = Test::new(&format!("twins-{n}"));
        let (olga, bob) = (member("olga", "team"), member("bob", "team"));
        let (with_it, without) = ("notes/one", "notes/two");
        b.write("team", with_it, &page(&hers));
        b.write("team", without, &page(&his));
        let line = hers
            .lines()
            .find(|l| l.contains("payroll"))
            .unwrap()
            .to_owned();
        let mut count = 0;
        let mut both = |what: &str, params: &dyn Fn(&str) -> Value| {
            count += 1;
            let [one, two] = [with_it, without].map(|slug| {
                heard(
                    &b,
                    &bob,
                    slug,
                    what,
                    &with(
                        &params(slug),
                        if what == "get_page" {
                            json!({})
                        } else {
                            json!({ "request_id": format!("{slug} {count}") })
                        },
                    ),
                )
            });
            assert_eq!(one, two, "{case}: {what}");
            let is_his = params(without).to_string().contains("payroll");
            assert!(is_his || !one.contains("payroll"), "{case}: {what}: {one}");
            if let Some(text) = b.text("team", with_it) {
                assert!(text.contains(&line), "{case}: {what} lost the line: {text}");
            }
            one
        };
        let read = |slug: &str| {
            b.ok(
                &bob,
                "get_page",
                json!({ "slug": slug, "source_id": "team", "include_content": true }),
            )
        };
        let content = |slug: &str| read(slug)["content"].as_str().unwrap().to_owned();
        let whole = |slug: &str, change: &dyn Fn(String) -> String| json!({ "content": change(content(slug)), "expected_revision": read(slug)["revision"] });
        let edit = |slug: &str, edits: Value| json!({ "edits": edits, "expected_revision": read(slug)["revision"] });
        let section = |slug: &str, heading: &str, mode: &str| json!({ "section": { "heading": heading, "mode": mode, "content": "more" }, "expected_revision": read(slug)["revision"] });

        both("get_page", &|_| json!({ "include_content": true }));
        for from in 1..20 {
            both(
                "get_page",
                &|_| json!({ "lines": { "from": from, "count": 2 } }),
            );
        }
        assert!(both("put_page", &|s| whole(s, &|t| t)).contains("\"noop\":true"));
        for new in ["intro", "INTRO", "## Facts", "tea", "payroll", "2"] {
            both("put_page", &|s| whole(s, &|t| t.replace("intro", new)));
            both("put_page", &|s| whole(s, &|t| t.replace(new, "intro")));
        }
        // A table of his own, right or wrong, and none.
        for rows in [
            row("1", "payroll", "private"),
            row("1", "payroll", "world"),
            row("2", "guess", "world"),
            String::new(),
        ] {
            both("put_page", &|s| whole(s, &|_| page(&rows)));
        }
        both("put_page", &|s| {
            whole(s, &|t| {
                t.replace("|\n<!--- gbrain", "|\n| 9 | payroll | fact | 1.0 | world | medium |  |  | chat |  |\n<!--- gbrain")
            })
        });
        for old in [
            "intro",
            "payroll",
            "tea",
            "| 2 |",
            "private",
            "gbrain:facts:begin",
            "\n\n## End",
            "\n\n\n",
        ] {
            both("edit_page", &|s| {
                edit(s, json!([{ "old_text": old, "new_text": "new" }]))
            });
        }
        for heading in ["End", "Facts", "payroll"] {
            for mode in ["append", "prepend", "replace"] {
                both("edit_page", &|s| section(s, heading, mode));
            }
        }
        both("put_page", &|_| json!({ "content": "other\n" }));
        both(
            "put_page",
            &|_| json!({ "content": "other\n", "expected_revision": "0" }),
        );

        // She changes her line meanwhile, and the version he has read is still the newest to him.
        let (before, text) = (
            [read(with_it), read(without)],
            b.text("team", with_it).unwrap(),
        );
        let (was, line) = (&line, line.replace("| medium |", "| medium|"));
        b.ok(&olga, "put_page", json!({ "slug": with_it, "content": text.replace(was, &line), "force": true, "request_id": "hers" }));
        for (slug, read) in [with_it, without].iter().zip(&before) {
            let new = read["content"]
                .as_str()
                .unwrap()
                .replace("end\n", "the end\n");
            b.ok(&bob, "put_page", json!({ "slug": slug, "content": new, "expected_revision": read["revision"], "request_id": format!("{slug} meanwhile") }));
        }
        assert!(b.text("team", with_it).unwrap().contains(&line), "{case}");

        // It goes away and comes back with the line.
        for what in ["delete_page", "restore_page"] {
            let [one, two] = [with_it, without].map(|slug| {
                heard(
                    &b,
                    &bob,
                    slug,
                    what,
                    &if what == "delete_page" {
                        json!({ "force": true, "request_id": format!("{what} {slug}") })
                    } else {
                        json!({ "request_id": format!("{what} {slug}") })
                    },
                )
            });
            assert_eq!(one, two, "{case}");
        }
        assert!(b.text("team", with_it).unwrap().contains(&line), "{case}");
        b.commit("team");
        assert!(b.in_git("team", with_it).unwrap().contains(&line), "{case}");
    }
}

/// `remember` and `forget` write to the same table.
#[test]
fn a_fact_he_adds_says_nothing_of_the_ones_he_cannot_read() {
    let b = Test::new("twins-facts");
    let bob = member("bob", "team");
    let rows = |n: usize| row(&n.to_string(), "tea", "world");
    b.write(
        "team",
        "notes/one",
        &page(&(row("1", "payroll", "private") + &rows(2) + &row("3", "a raise", "private"))),
    );
    b.write("team", "notes/two", &page(&rows(1)));
    let id = |v: &Value| v["id"].as_str().unwrap_or_else(|| panic!("{v}")).to_owned();
    let mut seen = Vec::new();
    for slug in ["notes/one", "notes/two"] {
        let say = |fact: &str, more: Value| {
            b.ok(&bob, "remember", with(&json!({ "fact": fact, "provenance": "chat", "entity": slug, "source_id": "team", "request_id": format!("{slug} {fact}") }), more))
        };
        let mut all = Vec::new();
        for (fact, more) in [
            ("coffee", json!({})),
            ("milk", json!({})),
            ("tea", json!({})),
        ] {
            let mut said = say(fact, more);
            let its = id(&said);
            all.push(said["status"].clone());
            said["persistence"]["git_commit"] = Value::Null;
            all.push(said.to_string().replace(&its, "ID").into());
        }
        let milk = id(&say("milk", json!({})));
        let mut said = say("oat milk", json!({ "replaces": milk }));
        let oat = id(&said);
        said["persistence"]["git_commit"] = Value::Null;
        all.push(
            said.to_string()
                .replace(&oat, "OAT")
                .replace(&milk, "MILK")
                .into(),
        );
        let mut gone = b.ok(
            &bob,
            "forget",
            json!({ "fact_id": oat, "request_id": format!("{slug} forget") }),
        );
        gone["persistence"]["git_commit"] = Value::Null;
        all.push(gone.to_string().replace(&oat, "OAT").into());
        all.push(
            b.ok(
                &bob,
                "get_page",
                json!({ "slug": slug, "include_content": true }),
            )["content"]
                .clone(),
        );
        seen.push(
            Value::from(all)
                .to_string()
                .replace(slug, "PAGE")
                .replace("notes one", "PAGE")
                .replace("notes two", "PAGE"),
        );
    }
    assert_eq!(seen[0], seen[1]);
    let text = b.text("team", "notes/one").unwrap();
    assert!(
        text.contains(&row("1", "payroll", "private"))
            && text.contains(&row("3", "a raise", "private")),
        "{text}"
    );

    // Of a table that can't be read, only the owner is told what is wrong with it.
    b.write("team", "notes/odd", &page(&row("1", "payroll", "secret")));
    let say = |r: &str| json!({ "fact": "tea", "provenance": "chat", "entity": "notes/odd", "source_id": "team", "request_id": r });
    let (his, hers) = (
        b.ask(&bob, "remember", say("o1")).unwrap_err(),
        b.ask(&member("olga", "team"), "remember", say("o2"))
            .unwrap_err(),
    );
    assert_eq!(
        (&*his.code, &*hers.code),
        ("invalid_fence", "invalid_fence")
    );
    assert!(
        !his.message.contains("private") && hers.message.contains("private"),
        "{his:?} {hers:?}"
    );
}

/// Hidden lines are a few more to read, which takes less than the disk. Asking Git about them would take twenty times as long as the whole save.
#[test]
fn a_save_takes_as_long_with_lines_he_cannot_read_as_without() {
    let b = Test::new("twins-time");
    let bob = member("bob", "team");
    let hers: String = (2..12)
        .map(|n| row(&n.to_string(), &format!("payroll {n}"), "private"))
        .collect();
    b.write(
        "team",
        "notes/one",
        &page(&(row("1", "tea", "world") + &hers)),
    );
    b.write("team", "notes/two", &page(&row("1", "tea", "world")));
    let read = |slug: &str| b.ok(&bob, "get_page", json!({ "slug": slug }))["revision"].clone();
    // While the save before it waits, and once Git has all of them.
    for (times, waits) in [(60, true), (20, false)] {
        let mut took = [Vec::new(), Vec::new()];
        for n in 0..times {
            for (slug, took) in ["notes/one", "notes/two"].iter().zip(&mut took) {
                if !waits {
                    b.commit("team");
                }
                let params = json!({ "slug": slug, "expected_revision": read(slug), "request_id": format!("{slug} {waits} {n}"), "section": { "heading": "End", "mode": "replace", "content": format!("{waits} {n}") } });
                let at = Instant::now();
                b.ok(&bob, "edit_page", params);
                took.push(at.elapsed());
            }
        }
        let [one, two] = took.map(|mut all| {
            all.sort();
            all[all.len() / 2]
        });
        println!("with: {one:?}, without: {two:?}");
        assert!(
            one < two * 2 + Duration::from_millis(5),
            "with: {one:?}, without: {two:?}"
        );
    }
    assert!(
        b.text("team", "notes/one").unwrap().contains("payroll")
            && b.ask(&local(), "get_page", json!({ "slug": "notes/one" }))
                .is_ok()
    );
}
