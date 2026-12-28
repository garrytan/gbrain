//! A brain from another database: copied by the program, stopped in the middle, and compared row by row.

use gbrain_query::brain::Brain;
use gbrain_records::access::Caller;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn folder(name: &str) -> Folder {
    let dir = std::env::temp_dir().join(format!("gbrain-copy-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Folder(dir)
}

fn begin() -> Value {
    json!({ "begin": { "from": { "brain": "other", "pages": 3 }, "columns": { "model_4": 4 } } })
}
fn hex(v: [f32; 4]) -> String {
    v.iter().map(|x| format!("{:08x}", x.to_bits())).collect()
}
fn page(id: u64, slug: &str, private: bool, text: &str) -> Value {
    json!({ "page": {
        "id": id, "open": !private, "private": private,
        "page": { "source": "s", "slug": slug, "kind": "note", "title": slug, "revision": format!("r{id}"),
                  "frontmatter": "{\"rating\": 12345678901234567890}", "kept": { "postgres": format!("{{\"id\": {id}}}") } },
        "body": { "truth": text, "timeline": "" },
        "chunks": [{ "text": text, "source": "compiled_truth", "kept": { "postgres": "{\"id\": 5}" } }],
        "vectors": { "model_4": [[0, hex([0.6, 0.8, 0.0, 0.0])]] },
        "versions": [], "links": [], "entries": [], "takes": [] } })
}
/// One of everything, with a private page, a private version of an open page, and lines that only the owner sees.
fn brain() -> Vec<Value> {
    let mut first = page(3, "people/alice-example", false, "Alice works at Acme.");
    let p = &mut first["page"];
    p["body"]["open"] = json!(["Alice works.", ""]);
    p["versions"] = json!([[7, true, { "title": "Alice", "frontmatter": "{}", "truth": "A secret.", "kept": { "postgres": "{}" } }],
                           [9, false, { "title": "Alice", "frontmatter": "{}", "truth": "Alice.", "kept": { "postgres": "{}" } }]]);
    p["links"] = json!([[4, { "to": 8, "to_slug": "companies/acme-example", "kind": "works_at", "context": "at Acme" }],
                        [5, { "to_slug": "nobody/yet", "kind": "mentions" }]]);
    p["entries"] = json!([[2, { "date": "2026-01-02", "summary": "Met.", "event_page": 11 }]]);
    p["takes"] = json!([[6, { "claim": "Good.", "kind": "opinion", "holder": "world", "weight": 0.7, "active": true }]]);
    let fact = |id: u64, text: &str, visibility: &str, open: bool| {
        json!({ "fact": { "id": id, "open": open, "fact": { "source": "s", "page": 3, "about": 3, "subject": "people/alice-example", "on": "people/alice-example",
            "text": text, "kind": "fact", "visibility": visibility, "confidence": 0.9, "kept": { "postgres": "{}" } } } })
    };
    vec![
        begin(),
        json!({ "settings": { "owner": "alice" } }),
        json!({ "source": { "id": "s", "kept": { "postgres": "{}" } } }),
        json!({ "source": { "id": "hers", "owner_only": true, "owners": ["alice"] } }),
        json!({ "member": { "id": "alice", "email": "alice@example.com" } }),
        json!({ "member": { "id": "bob" } }),
        first,
        page(8, "companies/acme-example", false, "Acme makes widgets."),
        page(11, "meetings/secret", true, "Nobody knows this."),
        fact(12, "She works at Acme.", "world", true),
        fact(13, "She wants to leave.", "private", false),
        json!({ "purged": { "source": "s", "content_hash": "abc" } }),
        json!({ "withdrawn": { "source": "s", "subject": "people/alice-example", "fingerprint": "f00" } }),
        json!({ "end": {} }),
    ]
}

/// What it said, and whether it went well.
fn run(what: &str, dir: &Path, lines: &[Value]) -> (Vec<Value>, String, bool) {
    let mut child = Command::new(PROGRAM)
        .arg(what)
        .arg(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    let mut input = child.stdin.take().unwrap();
    // One that refuses doesn't read to the end.
    let sent = std::thread::spawn(move || drop(input.write_all(text.as_bytes())));
    let out = child.wait_with_output().unwrap();
    sent.join().unwrap();
    let said = String::from_utf8(out.stdout).unwrap();
    let said = said
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    (
        said,
        String::from_utf8(out.stderr).unwrap(),
        out.status.success(),
    )
}
fn compared(dir: &Path, lines: &[Value]) -> Value {
    let (said, why, ok) = run("compare", dir, lines);
    assert!(ok, "{why}");
    said.last().unwrap().clone()
}
/// Private marks and other rows that differ.
fn differ(v: &Value) -> (u64, u64) {
    (
        v["private_marks"]["count"].as_u64().unwrap(),
        v["differences"]["count"].as_u64().unwrap(),
    )
}
fn copied(name: &str) -> Folder {
    let dir = folder(name);
    let (said, why, ok) = run("copy", &dir.0, &brain());
    assert!(ok, "{why}");
    assert_eq!(said.last().unwrap(), &json!({ "whole": true }));
    dir
}

#[test]
fn all_of_it_is_there_and_a_member_gets_no_private_word() {
    let dir = copied("all");
    let same = compared(&dir.0, &brain());
    assert_eq!(differ(&same), (0, 0), "{same}");
    assert_eq!(same["here"]["versions"], 2);
    assert_eq!(same["compared"]["embeddings"], 3);
    // Once more changes nothing.
    assert_eq!(run("copy", &dir.0, &brain()).0, [json!({ "whole": true })]);

    let b = Brain::open(&dir.0).unwrap();
    let now = b.records.store().snapshot().unwrap();
    let who = |id: &str| Caller {
        member: Some(id.into()),
        ..Caller::default()
    };
    let (alice, bob) = (who("alice"), who("bob"));
    assert!(now.read_page(&bob, 11).unwrap().is_none());
    assert!(now.read_page(&alice, 11).unwrap().is_some());
    assert!(now.read_fact(&bob, 13).unwrap().is_none());
    assert!(now.read_fact(&bob, 12).unwrap().unwrap().kept.is_null());
    assert_eq!(
        now.read_fact(&alice, 13).unwrap().unwrap().text,
        "She wants to leave."
    );
    assert_eq!(
        now.read_body(&bob, 3).unwrap().unwrap().truth,
        "Alice works."
    );
    let versions = |c: &Caller| now.read_versions(c, 3).unwrap();
    assert_eq!(versions(&bob).iter().map(|v| v.0).collect::<Vec<_>>(), [9]);
    assert!(versions(&bob)[0].1.kept.is_null());
    assert_eq!(versions(&alice).len(), 2);
    let page = now.read_page(&alice, 3).unwrap().unwrap();
    assert_eq!(page.kept["postgres"], "{\"id\": 3}");
    assert!(now.read_page(&bob, 3).unwrap().unwrap().kept.is_null());
}

type Tamper = fn(&mut Vec<Value>);

#[test]
fn every_row_that_differs_is_told() {
    let dir = copied("differs");
    let cases: [(&str, Tamper); 17] = [
        ("a page is missing here", |l| {
            l.insert(9, page(12, "people/charlie-example", false, "New."))
        }),
        ("a page is extra here", |l| drop(l.remove(7))),
        ("the last page is extra here", |l| drop(l.remove(8))),
        ("a text", |l| {
            l[7]["page"]["body"]["truth"] = "Acme makes gadgets.".into()
        }),
        ("a field", |l| {
            l[7]["page"]["page"]["frontmatter"] = "{\"rating\": 12345678901234567891}".into()
        }),
        ("what the store has no field for", |l| {
            l[7]["page"]["page"]["kept"]["postgres"] = "{}".into()
        }),
        ("a chunk", |l| {
            l[7]["page"]["chunks"][0]["text"] = "Else.".into()
        }),
        (
            "an embedding, by the least that half precision keeps",
            |l| {
                l[7]["page"]["vectors"]["model_4"][0][1] = hex([0.6005, 0.8, 0.0, 0.0]).into();
            },
        ),
        ("an embedding is extra here", |l| {
            l[7]["page"]["vectors"] = json!({})
        }),
        ("a version", |l| {
            l[6]["page"]["versions"][1][2]["truth"] = "Bob.".into()
        }),
        ("a link", |l| l[6]["page"]["links"][0][1]["to"] = 11.into()),
        ("an entry is extra here", |l| {
            l[6]["page"]["entries"] = json!([])
        }),
        ("a take", |l| {
            l[6]["page"]["takes"][0][1]["weight"] = 0.5.into()
        }),
        ("a fact", |l| {
            l[9]["fact"]["fact"]["confidence"] = 0.8.into()
        }),
        ("a fact is extra here", |l| drop(l.remove(10))),
        ("a member", |l| l[5]["member"]["disabled"] = true.into()),
        ("a source is extra here", |l| drop(l.remove(3))),
    ];
    for (what, tamper) in cases {
        let mut lines = brain();
        tamper(&mut lines);
        let found = compared(&dir.0, &lines);
        assert!(differ(&found).1 > 0, "{what}: {found}");
    }
}

#[test]
fn a_lost_private_mark_is_told_first() {
    let dir = copied("marks");
    let cases: [(&str, Tamper); 7] = [
        ("a page", |l| l[7]["page"]["private"] = true.into()),
        ("a page that is closed for another reason", |l| {
            l[7]["page"]["open"] = false.into()
        }),
        ("a version", |l| {
            l[6]["page"]["versions"][1][1] = true.into()
        }),
        ("a line of a page", |l| {
            l[6]["page"]["body"]["open"][0] = "Alice.".into()
        }),
        ("a fact", |l| {
            l[9]["fact"]["fact"]["visibility"] = "private".into()
        }),
        ("a purged page", |l| {
            l[11]["purged"]["content_hash"] = "other".into()
        }),
        ("a withdrawn fact", |l| {
            l[12]["withdrawn"]["fingerprint"] = "other".into()
        }),
    ];
    for (what, tamper) in cases {
        let mut lines = brain();
        tamper(&mut lines);
        let found = compared(&dir.0, &lines);
        assert!(differ(&found).0 > 0, "{what}: {found}");
    }
}

#[test]
fn a_copy_killed_in_the_middle_goes_on() {
    let dir = folder("killed");
    let mut all = brain();
    let end = all.split_off(9);
    all.extend(
        (20..4520).map(|n| page(n, &format!("notes/{n}"), n % 7 == 0, &format!("Note {n}."))),
    );
    all.extend(end.into_iter().map(|mut l| {
        if let Some(id) = l["fact"]["id"].as_u64() {
            l["fact"]["id"] = (id + 5000).into();
        }
        l
    }));
    let mut child = Command::new(PROGRAM)
        .arg("copy")
        .arg(&dir.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut said = BufReader::new(child.stdout.take().unwrap()).lines();
    for l in &all[..2500] {
        writeln!(input, "{l}").unwrap();
    }
    input.flush().unwrap();
    assert_eq!(said.next().unwrap().unwrap(), "{\"after\":0}");
    assert!(said.next().unwrap().unwrap().contains("saved_to"));
    child.kill().unwrap();
    child.wait().unwrap();

    assert!(Brain::open(&dir.0).is_err());
    assert!(run("compare", &dir.0, &all).1.contains("copy_not_finished"));
    // It has changed there meanwhile, or it's another brain.
    let mut other = all.clone();
    other[0]["begin"]["from"]["pages"] = 4.into();
    assert!(run("copy", &dir.0, &other).1.contains("source_changed"));

    // Stopped once more, this time by whoever reads the other side.
    let after = |n: u64| {
        let id = |l: &Value| l["page"]["id"].as_u64().or(l["fact"]["id"].as_u64());
        let rest = all.iter().filter(|l| id(l).is_none_or(|id| id > n));
        rest.cloned().collect::<Vec<_>>()
    };
    let (said, why, _) = run("copy", &dir.0, &all[..1]);
    assert!(why.contains("copy_cut_short"));
    let n = said[0]["after"].as_u64().unwrap();
    assert!(n > 1000, "{n}");
    let (said, why, ok) = run("copy", &dir.0, &after(n));
    assert!(ok, "{why}");
    assert_eq!(said.last().unwrap(), &json!({ "whole": true }));
    let same = compared(&dir.0, &all);
    assert_eq!(differ(&same), (0, 0), "{same}");
    assert_eq!(same["here"]["pages"], 4503);
    assert!(
        run("compare", &dir.0, &all[..100])
            .1
            .contains("compare_cut_short")
    );
}

#[test]
fn a_folder_with_something_else_is_left_alone() {
    let dir = folder("else");
    std::fs::create_dir_all(&dir.0).unwrap();
    std::fs::write(dir.0.join("notes.txt"), "mine").unwrap();
    assert!(run("copy", &dir.0, &brain()).1.contains("folder_not_empty"));
    assert!(run("compare", &dir.0, &brain()).1.contains("not_a_copy"));
    assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
}
