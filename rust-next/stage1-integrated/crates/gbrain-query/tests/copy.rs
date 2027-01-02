//! A brain from another database: copied by the program, stopped in the middle, and compared row by row.

use gbrain_query::brain::Brain;
use gbrain_query::copy::{change_on, copy_to};
use gbrain_query::links;
use gbrain_query::records::Records;
use gbrain_records::access::Caller;
use gbrain_records::files::Pages;
use gbrain_records::rows::{Change, Fact, Link, Page, Source, Take, TimelineEntry, Version};
use gbrain_records::store::Way;
use gbrain_save::memory::fact_id;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");

const UNSAYABLE: &str = "its fields can't be written as they are";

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
/// A page's file, with `more` lines among its fields.
fn file(slug: &str, private: bool, text: &str, more: &str) -> String {
    let mark = if private { "visibility: private\n" } else { "" };
    format!("---\ntype: note\ntitle: {slug}\nrating: 7\n{mark}{more}---\n\n{text}\n")
}
fn page(id: u64, slug: &str, private: bool, text: &str) -> Value {
    let mark = if private {
        ", \"visibility\": \"private\""
    } else {
        ""
    };
    json!({ "page": { "file": file(slug, private, text, ""),
        "id": id, "open": !private, "private": private,
        "page": { "source": "s", "slug": slug, "kind": "note", "title": slug, "revision": format!("r{id}"),
                  "frontmatter": format!("{{\"rating\": 7{mark}}}"), "kept": { "postgres": format!("{{\"id\": {id}}}") } },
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
    p["file"] = file("people/alice-example", false, "Alice works.", "").into();
    p["versions"] = json!([[7, true, { "title": "Alice", "frontmatter": "{}", "truth": "A secret.", "kept": { "postgres": "{}" } }],
                           [9, false, { "title": "Alice", "frontmatter": "{}", "truth": "Alice.", "kept": { "postgres": "{}" } }]]);
    p["links"] = json!([[4, { "to": 8, "to_slug": "companies/acme-example", "kind": "works_at", "context": "at Acme" }],
                        [5, { "to_slug": "nobody/yet", "kind": "mentions" }]]);
    p["entries"] = json!([[2, { "date": "2026-01-02", "summary": "Met.", "event_page": 11 }]]);
    p["takes"] = json!([[6, { "claim": "Good.", "kind": "opinion", "holder": "world", "weight": 0.7, "active": true }]]);
    // Its file says something else.
    let mut second = page(8, "companies/acme-example", false, "Acme makes widgets.");
    second["page"]["page"]["frontmatter"] = "{\"rating\": 8}".into();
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
        second,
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
    assert_eq!(
        same["files"],
        json!({ "in_git": 1, "kept_out": 1, "deleted": 0, "none": [{ "name": "s/companies/acme-example", "why": UNSAYABLE }] })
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
            l[7]["page"]["page"]["frontmatter"] = "{\"rating\": 9}".into()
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
    let saved: Value = serde_json::from_str(&said.next().unwrap().unwrap()).unwrap();
    let saved = saved["saved_to"].as_u64().unwrap();
    child.kill().unwrap();
    child.wait().unwrap();

    // Its files alone don't have everything, so it isn't made again from them, also if it was stopped after the list of its repositories was written.
    let sources = dir.0.join("sources.json");
    // It's still the same file, which nobody else can be called while it's open here. Its length can change: whoever opens it first after a kill repairs it.
    let store = || std::fs::File::open(dir.0.join("records.redb")).unwrap();
    let there = store();
    let is_same = || store().metadata().unwrap().ino() == there.metadata().unwrap().ino();
    for is_listed in [false, true] {
        if is_listed {
            std::fs::write(&sources, "[]").unwrap();
        }
        let why = Brain::open(&dir.0).err().unwrap().to_string();
        assert!(why.contains("copy_not_finished"), "{why}");
        assert!(is_same());
    }
    std::fs::remove_file(&sources).unwrap();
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
    // What it said was saved is there, also after others opened it.
    assert!(n >= saved, "{n} of {saved}");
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
fn a_git_that_is_too_old_is_told_before_anything_is_copied() {
    use std::os::unix::fs::PermissionsExt;
    let bin = folder("old-git-bin");
    std::fs::create_dir_all(&bin.0).unwrap();
    let git = bin.0.join("git");
    std::fs::write(&git, "#!/bin/sh\necho 'git version 2.39.5'\n").unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
    let dir = folder("old-git");
    let out = Command::new(PROGRAM)
        .arg("copy")
        .arg(&dir.0)
        .env("PATH", &bin.0)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    assert!(
        said.contains("2.39.5 is too old, install 2.40 or newer"),
        "{said}"
    );
    assert!(!dir.0.exists());
}

#[test]
fn a_copy_started_in_a_folder_whose_repository_is_gone_is_made() {
    let from = folder("no-repository");
    std::fs::create_dir_all(&from.0).unwrap();
    std::fs::write(from.0.join(".git"), "gitdir: /gone/.git/worktrees/notes\n").unwrap();
    let lines: String = brain().iter().map(|l| format!("{l}\n")).collect();
    std::fs::write(from.0.join("lines"), lines).unwrap();
    let dir = folder("from-no-repository");
    let out = Command::new(PROGRAM)
        .arg("copy")
        .arg(&dir.0)
        .current_dir(&from.0)
        .stdin(std::fs::File::open(from.0.join("lines")).unwrap())
        .output()
        .unwrap();
    let why = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{why}");
    assert_eq!(differ(&compared(&dir.0, &brain())), (0, 0));
}

const FULL: u64 = 200 << 20;
type Round = fn(
    gbrain_query::copy::Free<'_>,
    &Path,
    std::io::Cursor<String>,
    &mut Vec<u8>,
) -> gbrain_records::store::Result<()>;
/// What it answers on a disk that has room when it's asked the first `times`, and hardly any afterwards, and how often it asked.
fn on_a_disk_that_fills(
    round: Round,
    times: u32,
    dir: &Path,
    lines: &[Value],
) -> (Result<String, String>, u32) {
    let asked = std::cell::Cell::new(0);
    let free = |_: &Path| {
        asked.set(asked.get() + 1);
        Ok(Some(if asked.get() > times { FULL } else { 1 << 40 }))
    };
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    let mut said = Vec::new();
    let done = round(&free, dir, std::io::Cursor::new(text), &mut said);
    let said = String::from_utf8(said).unwrap();
    (
        done.map(|()| said.clone())
            .map_err(|e| format!("{said}{e}")),
        asked.get(),
    )
}

#[test]
fn a_copy_stops_before_its_disk_is_full_wherever_it_is_and_goes_on_later() {
    let lines = brain();
    let whole = folder("room");
    let (done, asks) = on_a_disk_that_fills(copy_to, u32::MAX, &whole.0, &lines);
    assert!(done.unwrap().ends_with("{\"whole\":true}\n"));
    // Before its rows, before its files and while they are written.
    assert!(asks >= 3, "{asks}");
    for times in 0..asks {
        let dir = folder(&format!("room-{times}"));
        let why = on_a_disk_that_fills(copy_to, times, &dir.0, &lines).0;
        let why = why.unwrap_err();
        assert!(
            why.contains("disk_full: ") && why.contains("has 200 MB left"),
            "{why}"
        );
        assert!(!why.contains("whole"), "{why}");
        assert!(
            run("compare", &dir.0, &lines)
                .1
                .contains("copy_not_finished")
        );

        let (said, why, _) = run("copy", &dir.0, &lines[..1]);
        assert!(why.contains("copy_cut_short"), "{why}");
        let after = said[0]["after"].as_u64().unwrap();
        assert_eq!(after, if times == 0 { 0 } else { 13 });
        let id = |l: &Value| l["page"]["id"].as_u64().or(l["fact"]["id"].as_u64());
        let rest = lines.iter().filter(|l| id(l).is_none_or(|id| id > after));
        let (said, why, ok) = run("copy", &dir.0, &rest.cloned().collect::<Vec<_>>());
        assert!(ok, "{why}");
        assert_eq!(said.last().unwrap(), &json!({ "whole": true }));
        let same = compared(&dir.0, &lines);
        assert_eq!(differ(&same), (0, 0), "{same}");
    }
}

#[test]
fn a_disk_says_how_much_is_free_or_nothing() {
    let free = |at: &str| gbrain_git::free(Path::new(at)).unwrap();
    assert!(free("/").is_some());
    // One that counts no blocks isn't full.
    if cfg!(target_os = "linux") {
        assert_eq!(free("/proc"), None);
    }
}

#[test]
fn a_folder_with_something_else_is_left_alone() {
    let dir = folder("else");
    std::fs::create_dir_all(&dir.0).unwrap();
    std::fs::write(dir.0.join("notes.txt"), "mine").unwrap();
    assert!(run("copy", &dir.0, &brain()).1.contains("folder_not_empty"));
    assert!(run("compare", &dir.0, &brain()).1.contains("not_a_copy"));
    assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);

    // One that was stopped while it wrote its first files is a copy that isn't begun yet.
    std::fs::rename(dir.0.join("notes.txt"), dir.0.join("copy.json.new")).unwrap();
    std::fs::write(dir.0.join("search-columns.json"), "{}").unwrap();
    let (said, why, ok) = run("copy", &dir.0, &brain());
    assert!(ok, "{why}");
    assert_eq!(said.last().unwrap()["whole"], true);
}

/// Everything in a repository: what is in its commits, and what none has any more.
fn in_git(dir: &Path, source: &str) -> String {
    let mut git = Command::new("git");
    git.current_dir(dir.join("files").join(source));
    let out = git
        .args(["cat-file", "--batch-all-objects", "--batch"])
        .output()
        .unwrap();
    assert!(out.status.success());
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A repository with a file of each kind, and the brain that goes with it: `same` as its file, `page` and `file` otherwise, `secret` in no commit.
fn with_a_checkout(root: &Path) -> Vec<Value> {
    std::fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q", "-b", "notes"]);
    let there = |slug: &str| {
        format!("---\nrating: 7\ntype: note\ntitle: {slug}\n---\nThere it says {slug}.\r\n")
    };
    for slug in ["same", "page", "file"] {
        std::fs::write(root.join(format!("{slug}.md")), there(slug)).unwrap();
    }
    std::fs::write(root.join("README.md"), "# About\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "start"]);
    let left = file("secret", true, "Nobody reads this.", "");
    std::fs::write(root.join("secret.md"), &left).unwrap();
    let commit = git(root, &["rev-parse", "HEAD"]);
    let mut lines = vec![begin()];
    lines[0]["begin"]["checkouts"] = json!([{ "source": "s", "root": root, "branch": "notes", "commit": commit.trim(), "push": "never",
        "left": { "secret.md": gbrain_git::hash(left.as_bytes()) } }]);
    let named = |id: u64, slug: &str, private: bool, text: &str, own: Value| {
        let mut p = page(id, slug, private, text);
        p["page"]["own"] = own;
        p
    };
    let own = |slug: &str, how: &str| json!({ "path": format!("{slug}.md"), "how": how, "text": there(slug) });
    let mut same = named(
        1,
        "same",
        false,
        "There it says same.",
        own("same", "in_git"),
    );
    same["page"]["file"] = Value::Null;
    same["page"]["body"]["truth"] = json!("There it says same.\r");
    lines.push(same);
    lines.push(named(
        2,
        "page",
        false,
        "Here it says otherwise.",
        own("page", "page"),
    ));
    lines.push(named(
        3,
        "file",
        false,
        "Here it says otherwise.",
        own("file", "file"),
    ));
    lines.push(named(
        4,
        "secret",
        true,
        "Nobody reads this.",
        json!({ "path": "secret.md", "how": "beside" }),
    ));
    lines.push(json!({ "settings": { "owner": "alice" } }));
    lines.push(json!({ "source": { "id": "s" } }));
    lines.push(json!({ "member": { "id": "alice", "email": "alice@example.com" } }));
    lines.push(json!({ "member": { "id": "bob" } }));
    lines.push(json!({ "end": {} }));
    lines
}

#[test]
fn a_source_keeps_the_repository_it_has_and_nothing_is_written_there_until_it_is_opened() {
    let (dir, repo) = (folder("checkout"), folder("checkout-notes"));
    let lines = with_a_checkout(&repo.0);
    let seen = || {
        let status = git(&repo.0, &["status", "--porcelain", "--ignored"]);
        status + &git(&repo.0, &["for-each-ref"]) + &git(&repo.0, &["ls-files", "-s"])
    };
    let before = seen();
    let (said, why, ok) = run("copy", &dir.0, &lines);
    assert!(ok, "{why}");
    assert_eq!(said.last().unwrap(), &json!({ "whole": true }));
    let same = compared(&dir.0, &lines);
    assert_eq!(differ(&same), (0, 0), "{same}");
    let files = &same["files"];
    let counts =
        ["in_git", "kept_out", "page_counts", "file_counts"].map(|k| files[k].as_u64().unwrap());
    assert_eq!(
        (counts, &files["none"]),
        ([1, 1, 1, 1], &json!([])),
        "{files}"
    );
    assert_eq!(seen(), before);

    // Opened, it reads the one file, and commits the one page.
    let b = Brain::open(&dir.0).unwrap();
    let Records::Followed(files) = &b.records else {
        panic!()
    };
    files.round("s").unwrap();
    let text = |id: u64| {
        let now = b.records.store().snapshot().unwrap();
        now.read_body(&Caller::local(), id).unwrap().unwrap().truth
    };
    assert_eq!(
        [text(2).trim(), text(3).trim()],
        ["Here it says otherwise.", "There it says file."]
    );
    drop(b);
    assert!(git(&repo.0, &["show", "notes:page.md"]).contains("Here it says otherwise."));
    let parent = git(&repo.0, &["rev-parse", "notes~1"]);
    assert_eq!(
        json!(parent.trim()),
        lines[0]["begin"]["checkouts"][0]["commit"]
    );
    assert!(!git(&repo.0, &["log", "-p", "--all"]).contains("Nobody reads this"));
    assert_eq!(git(&repo.0, &["status", "--porcelain"]), "?? secret.md\n");
}

#[test]
fn a_checkout_that_lost_the_commit_its_pages_were_held_against_is_refused() {
    let (dir, repo) = (folder("lost"), folder("lost-notes"));
    let lines = with_a_checkout(&repo.0);
    git(&repo.0, &["commit", "-q", "--amend", "-m", "again"]);
    let (_, why, ok) = run("copy", &dir.0, &lines);
    assert!(!ok && why.contains("source_changed"), "{why}");
}

#[test]
fn a_page_whose_file_would_say_less_or_more_has_none_and_is_named() {
    let dir = folder("files");
    let mut all = brain();
    let odd: [(&str, &str, Tamper1); 9] = [
        (
            "notes/what?",
            "its name can't be the name of a file",
            |_| (),
        ),
        ("notes/came", "it came without a file", |p| {
            drop(p.as_object_mut().unwrap().remove("file"))
        }),
        (
            "notes/short",
            "its file wouldn't have all of its text",
            |p| p["file"] = file("notes/short", false, "It is", "").into(),
        ),
        (
            "notes/other",
            "its fields can't be written as they are",
            |p| p["file"] = file("notes/other", false, "It is short.", "more: 1\n").into(),
        ),
        ("notes/open", "its file doesn't say who may read it", |p| {
            p["private"] = true.into()
        }),
        ("notes/shut", "its file doesn't say who may read it", |p| {
            p["file"] = file("notes/shut", true, "It is short.", "").into()
        }),
        (
            "notes/low",
            "its file would be trusted more than the page",
            |p| p["page"]["trust"] = "agent_written".into(),
        ),
        ("notes/rows", "its file would have private facts", |p| {
            let table = "It is short.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | A walrus | fact | 1.0 | private | medium |  |  | chat |  |\n<!--- gbrain:facts:end -->";
            p["file"] = file("notes/rows", false, table, "").into();
        }),
        ("notes/given", "it came with a reason", |p| {
            let p = p.as_object_mut().unwrap();
            p.remove("file");
            p.insert("no_file".into(), "it came with a reason".into());
        }),
    ];
    for (id, (slug, _, change)) in (20..).zip(&odd) {
        let mut one = page(id, slug, false, "It is short.");
        change(&mut one["page"]);
        if *slug == "notes/open" {
            one["page"]["open"] = false.into();
            one["page"]["page"]["frontmatter"] =
                page(id, slug, true, "")["page"]["page"]["frontmatter"].clone();
        }
        all.insert(9 + usize::try_from(id).unwrap() - 20, one);
    }
    for l in &mut all {
        if let Some(id) = l["fact"]["id"].as_u64() {
            l["fact"]["id"] = (id + 100).into();
        }
    }
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let same = compared(&dir.0, &all);
    assert_eq!(differ(&same), (0, 0), "{same}");
    let mut want: Vec<Value> = odd
        .iter()
        .map(|(slug, why, _)| json!({ "name": format!("s/{slug}"), "why": why }))
        .collect();
    let mut none = same["files"]["none"].as_array().unwrap().clone();
    let by = |v: &Value| v["name"].to_string();
    want.push(json!({ "name": "s/companies/acme-example", "why": UNSAYABLE }));
    want.sort_by_key(by);
    none.sort_by_key(by);
    assert_eq!(none, want);
    let there = in_git(&dir.0, "s");
    assert!(there.contains("Alice works."));
    for word in [
        "walrus",
        "Nobody knows",
        "It is short",
        "Alice works at Acme",
    ] {
        assert!(!there.contains(word), "{word}");
    }
}
type Tamper1 = fn(&mut Value);

#[test]
fn a_very_long_number_keeps_its_digits_and_its_page_has_a_file() {
    let (dir, mut all) = (folder("long"), brain());
    let mut one = page(20, "notes/long", false, "It was counted.");
    one["page"]["file"] = file("notes/long", false, "It was counted.", "id: 1234567890123456789\nof: [-9223372036854775807, 9007199254740991]\n").into();
    let fields = |id: &str, of: &str| format!("{{\"rating\": 7, \"id\": {id}, \"of\": [{of}, 9007199254740991]}}");
    let as_text = fields("\"1234567890123456789\"", "\"-9223372036854775807\"");
    one["page"]["page"]["frontmatter"] = as_text.clone().into();
    one["page"]["versions"] = json!([[30, false, { "title": "Long", "frontmatter": as_text, "truth": "Once.", "kept": { "postgres": "{}" } }]]);
    all.retain(|l| l.get("fact").is_none());
    let at = all.len() - 3;
    all.insert(at, one);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    {
        let b = Brain::open(&dir.0).unwrap();
        let ask = json!({ "source_id": "s", "slug": "notes/long" });
        let page = b.command(Caller::local(), serde_json::from_value(json!({})).unwrap(), "get_page", &ask).unwrap();
        let fields = &page["answer"]["frontmatter"];
        assert_eq!((&fields["id"], &fields["of"]), (&json!("1234567890123456789"), &json!(["-9223372036854775807", 9_007_199_254_740_991_i64])), "{page}");
        assert!(page["answer"]["notices"].as_array().is_none_or(|n| n.iter().all(|n| n["code"] != "no_file")), "{page}");
    }
    // Whoever holds it against the brain it's from gets the same from a number and from the text of its digits.
    let differences = |all: &[Value]| differ(&compared(&dir.0, all)).1;
    assert_eq!(differences(&all), 0);
    let changed = |l: &mut Value, id: &str| {
        l["page"]["page"]["frontmatter"] = fields(id, "-9223372036854775807").into();
        l["page"]["versions"][0][2]["frontmatter"] = l["page"]["page"]["frontmatter"].clone();
    };
    changed(&mut all[at], "1234567890123456789");
    assert_eq!(differences(&all), 0);
    changed(&mut all[at], "1234567890123456788");
    assert_eq!(differences(&all), 3);
    // A number that isn't long is no text.
    changed(&mut all[at], "1234567890123456789, \"rating\": \"7\"");
    assert_eq!(differences(&all), 3);
}

#[test]
fn a_page_without_a_file_is_read_by_whoever_may_and_not_changed() {
    let (dir, mut all) = (folder("unfiled"), brain());
    all.insert(3, json!({ "member": { "id": "bob" } }));
    let whole = format!("---\nA plan.\n\n{HEAD}{}{FOOT}", row(1, "A walrus", "private"));
    let mut open = page(20, "people/müller--x", false, &whole);
    open["page"]["body"] = json!({ "truth": whole, "timeline": "Met.", "open": ["---\nA plan.", "Met."] });
    open["page"]["page"]["kept"]["rows"] = json!({ "tags": ["{\"tag\": \"friend\"}"] });
    open["page"]["page"]["other_names"] = json!([{ "slug": "people/before", "moved": true }]);
    let mut shut = page(21, "notes/What?", true, "Nobody else.");
    shut["page"]["page"]["title"] = "What: \"a\"\nb".into();
    let mut plain = page(22, "notes/plain", false, "It is plain.");
    plain["page"]["page"]["frontmatter"] = "{\"visibility\": \"internal\", \"id\": 12345678901234567890}".into();
    for one in [open, shut, plain] {
        let at = all.iter().position(|l| l.get("fact").is_some()).unwrap();
        all.insert(at, one);
    }
    for l in &mut all {
        if let Some(id) = l["fact"]["id"].as_u64() {
            l["fact"]["id"] = (id + 100).into();
        }
    }
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let ask = |who: Option<&str>, name: &str, more: Value| {
        let caller = who.map_or_else(Caller::local, |m| Caller { member: Some(m.into()), ..Caller::default() });
        let mut ask = json!({ "source_id": "s" });
        ask.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        b.command(caller, serde_json::from_value(json!({})).unwrap(), name, &ask).unwrap()
    };
    let read = |who, slug: &str| ask(who, "get_page", json!({ "slug": slug, "include_content": true }));

    let his = &read(None, "people/müller--x")["answer"];
    assert_eq!(his["compiled_truth"], whole, "{his}");
    assert_eq!((&his["timeline"], &his["tags"], &his["frontmatter"]), (&json!("Met."), &json!(["friend"]), &json!({ "rating": 7 })));
    assert_eq!((&his["visibility"], &his["persistence"]["file_written"], &his["resolved_slug"]), (&json!("world"), &json!(false), &Value::Null));
    assert_eq!(his["notices"][0]["code"], "no_file", "{his}");
    for name in ["People/Müller--x", "people/before"] {
        assert_eq!(read(None, name)["answer"]["slug"], "people/müller--x", "{name}");
    }
    let lines = ask(None, "get_page", json!({ "slug": "people/müller--x", "lines": { "from": 2, "count": 1 } }));
    assert_eq!(lines["answer"]["window"]["text"], "A plan.\n", "{lines}");

    let bobs = &read(Some("bob"), "people/müller--x");
    assert_eq!(bobs["answer"]["compiled_truth"], "---\nA plan.", "{bobs}");
    assert!(!bobs.to_string().contains("walrus"), "{bobs}");
    let secret = read(None, "notes/What?");
    assert_eq!((&secret["answer"]["compiled_truth"], &secret["answer"]["visibility"]), (&json!("Nobody else."), &json!("private")), "{secret}");
    let said = [read(Some("bob"), "notes/What?"), read(Some("bob"), "notes/Who?")].map(|a| a["refused"].to_string().replace("What", "Who"));
    assert_eq!(said[0], said[1]);
    let plain = read(Some("bob"), "notes/plain");
    assert_eq!((&plain["answer"]["compiled_truth"], &plain["answer"]["visibility"]), (&json!("It is plain."), &json!("world")), "{plain}");

    // What was read is one text with its fields, as in a file.
    let whole = secret["answer"]["content"].as_str().unwrap();
    let file = gbrain_pages::Files.read("s", "notes/what.md", whole.as_bytes()).unwrap().unwrap().content;
    assert_eq!((&*file.page.title, file.page.is_private(), file.body.truth.trim()), ("What: \"a\"\nb", true, "Nobody else."));

    for (name, more) in [("put_page", json!({ "content": "x", "force": true })), ("delete_page", json!({ "force": true }))] {
        for slug in ["people/müller--x", "notes/plain"] {
            let mut more = more.clone();
            more["slug"] = slug.into();
            more["request_id"] = format!("{name} {slug}").into();
            assert_eq!(ask(None, name, more)["refused"]["code"], "engine_capability_missing", "{name} {slug}");
        }
    }
}

#[test]
fn a_copy_killed_while_its_files_are_made_ends_whole() {
    let dir = folder("finish");
    let mut all = brain();
    let end = all.split_off(9);
    all.extend(
        (20..3020).map(|n| page(n, &format!("notes/{n}"), n % 7 == 0, &format!("Note {n}."))),
    );
    all.extend(end.into_iter().map(|mut l| {
        if let Some(id) = l["fact"]["id"].as_u64() {
            l["fact"]["id"] = (id + 5000).into();
        }
        l
    }));
    let text: String = all.iter().map(|l| format!("{l}\n")).collect();
    let only_facts = |l: &&Value| l["page"].is_null();
    let rest: String = all
        .iter()
        .filter(only_facts)
        .filter(|l| l["fact"].is_null())
        .map(|l| format!("{l}\n"))
        .collect();
    let mut stopped = 0;
    for wait in 0.. {
        let mut child = Command::new(PROGRAM)
            .arg("copy")
            .arg(&dir.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut said = BufReader::new(child.stdout.take().unwrap()).lines();
        // All rows are in from the second time on, and only the files are left to make.
        let lines = if wait == 0 {
            text.clone()
        } else {
            rest.clone()
        };
        let sent = std::thread::spawn(move || drop(input.write_all(lines.as_bytes())));
        if wait == 0 {
            while !dir.0.join("files").exists() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        } else {
            std::thread::sleep(std::time::Duration::from_millis(wait * 7));
        }
        let ended = child.try_wait().unwrap().is_some();
        let _ = child.kill();
        child.wait().unwrap();
        sent.join().unwrap();
        if ended {
            assert_eq!(said.by_ref().last().unwrap().unwrap(), "{\"whole\":true}");
            break;
        }
        if !dir.0.join("sources.json").exists() {
            stopped += 1;
            assert!(Brain::open(&dir.0).is_err(), "after {wait}");
            assert!(run("compare", &dir.0, &all).1.contains("copy_not_finished"));
        }
    }
    assert!(stopped > 3, "{stopped}");
    assert!(!dir.0.join("copying").exists());
    let same = compared(&dir.0, &all);
    assert_eq!(differ(&same), (0, 0), "{same}");
    assert_eq!(
        same["files"],
        json!({ "in_git": 2572, "kept_out": 430, "deleted": 0, "none": [{ "name": "s/companies/acme-example", "why": UNSAYABLE }] })
    );
    assert!(!in_git(&dir.0, "s").contains("visibility: private"));
    // Without its records it isn't made again from its files, which don't have everything.
    std::fs::remove_file(dir.0.join("records.redb")).unwrap();
    let Err(why) = Brain::open(&dir.0) else {
        panic!("it opened")
    };
    assert!(why.to_string().contains("copy_damaged"), "{why}");
}

const HEAD: &str = "## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n";
const FOOT: &str = "<!--- gbrain:facts:end -->";
fn row(n: u64, text: &str, visibility: &str) -> String {
    format!("| {n} | {text} | fact | 1.0 | {visibility} | medium |  |  | chat |  |\n")
}
fn takes(rows: &str) -> String {
    format!(
        "\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n{rows}<!--- gbrain:takes:end -->"
    )
}
/// One page with this text, of which everybody gets `open`, and these facts and takes.
fn with_tables(text: &str, open: &str, facts: Vec<Value>, more: Value) -> Vec<Value> {
    let mut one = page(3, "notes/plan", false, text);
    let p = one["page"].as_object_mut().unwrap();
    p.insert("file".into(), file("notes/plan", false, open, "").into());
    p["body"]["open"] = json!([open, ""]);
    p.extend(more.as_object().unwrap().clone());
    let mut all = vec![
        begin(),
        json!({ "settings": { "owner": "alice" } }),
        json!({ "source": { "id": "s" } }),
        json!({ "member": { "id": "alice", "email": "alice@example.com" } }),
        json!({ "member": { "id": "bob" } }),
        one,
    ];
    all.extend(facts);
    all.push(json!({ "end": {} }));
    all
}
fn on_plan(id: u64, n: u64, text: &str, visibility: &str) -> Value {
    json!({ "fact": { "id": id, "open": visibility == "world", "fact": { "source": "s", "page": 3, "about": 3, "subject": "notes/plan", "on": "notes/plan", "text": text, "kind": "fact",
        "visibility": visibility, "confidence": 1.0, "in_file": true, "kept": { "postgres": format!("{{\"id\": {id}, \"row_num\": {n}}}") } } } })
}
/// The owner changes the page's text.
fn changes(b: &Brain, change: impl Fn(&str) -> String) {
    let ask = |name: &str, more: Value| {
        let mut ask = json!({ "slug": "notes/plan", "source_id": "s" });
        ask.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        let key = serde_json::from_value(json!({})).unwrap();
        b.command(Caller::local(), key, name, &ask).unwrap()["answer"].take()
    };
    let page = ask("get_page", json!({ "include_content": true }));
    let (was, now) = (page["content"].as_str().expect("a page"), &page["revision"]);
    assert_ne!(change(was), was);
    let done = ask(
        "put_page",
        json!({ "content": change(was), "expected_revision": now, "request_id": now }),
    );
    assert_eq!(done["state"], "committed", "{done}");
}

#[test]
fn a_change_shows_nobody_what_an_older_text_kept_from_him() {
    let his = takes(
        "| 1 | The bridge will fall | bet | people/charlie-example | 0.9 | 2026-01 | chat |\n",
    );
    let open = format!("The plan.\n\n{HEAD}{}{FOOT}", row(1, "It rains", "world"));
    let text = format!("{open}{his}");
    let older = json!([[9, false, { "title": "Plan", "frontmatter": "{}", "truth": format!("Older. {text}"), "open": [format!("Older. {open}"), ""] }]]);
    // It was forgotten there, so nobody else gets it from the store. The file has its row.
    let all = with_tables(
        &text,
        &open,
        vec![on_plan(12, 1, "It rains", "private")],
        json!({ "versions": older }),
    );
    let dir = folder("takes");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    changes(&b, |t| t.replace("The plan.", "The new plan."));
    let bob = Caller {
        member: Some("bob".into()),
        ..Caller::default()
    };
    let now = b.records.store().snapshot().unwrap();
    let versions = now.read_versions(&bob, 3).unwrap();
    assert_eq!(versions.len(), 2);
    let body = now.read_body(&bob, 3).unwrap().unwrap();
    for text in versions.iter().map(|v| &v.1.truth).chain([&body.truth]) {
        assert!(
            text.contains("plan.") && !text.contains("bridge") && !text.contains("It rains"),
            "{text}"
        );
    }
    assert!(
        now.read_versions(&Caller::local(), 3)
            .unwrap()
            .iter()
            .all(|v| v.1.truth.contains("bridge"))
    );
}

/// A sync writes only on pages that it made for the contact, and the oldest record with its id says who made one.
#[test]
fn an_id_that_a_copied_page_got_here_is_nobodys_record() {
    let (text, id) = (
        "# Bob\n\nHis page.",
        "google_contact_id: people/c1\nemails: []\n",
    );
    let header = "{\"rating\": 7, \"google_contact_id\": \"people/c1\", \"emails\": []}";
    let kept = format!(
        "{{\"id\": 3, \"write_origin\": {{\"channel\": \"connector:google\"}}, \"frontmatter\": {header}}}"
    );
    let one = json!({ "source": "s", "slug": "notes/plan", "kind": "note", "title": "notes/plan", "revision": "r3", "frontmatter": header, "kept": { "postgres": kept } });
    let more = json!({ "file": file("notes/plan", false, text, id), "page": one });
    let dir = folder("ids");
    let (_, why, ok) = run("copy", &dir.0, &with_tables(text, text, vec![], more));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let first = || {
        let of = ["google_contact_id".to_string()];
        b.filled("s", &of, &[], true, None).unwrap()["pages"][0]["first"]["google_contact_id"]
            .take()
    };
    let his = first();
    assert_eq!(his["channel"], "connector:google");
    assert!(his["lead"].as_str().unwrap().starts_with(text), "{his}");
    changes(&b, |t| t.replace("His page.", "His page, and a line."));
    assert_eq!(first(), his);
    changes(&b, |t| t.replace("people/c1", "people/c2"));
    assert_eq!(first()["channel"], "here");
    changes(&b, |t| t.replace("a line", "another line"));
    assert_eq!(first()["channel"], "here");
    changes(&b, |t| t.replace("people/c2", "people/c1"));
    assert_eq!(first(), his);
}

#[test]
fn of_two_rows_with_the_same_words_the_file_has_the_one_it_says() {
    let (hers, open) = (row(1, "It rains", "private"), row(2, "It rains", "world"));
    let file = format!(
        "The plan.\n\n{HEAD}{open}{FOOT}{}",
        takes("| 2 | Good | bet | world | 0.9 | 2026-01 | chat |\n")
    );
    let text = file.replace(&open, &format!("{hers}{open}"));
    let take = |active: bool| json!({ "claim": "Good", "kind": "bet", "holder": "world", "weight": 0.9, "since": "2026-01", "active": active });
    let both = json!([[6, take(false)], [7, take(true)]]);
    let facts = vec![
        on_plan(12, 1, "It rains", "private"),
        on_plan(13, 2, "It rains", "world"),
    ];
    let all = with_tables(&text, &file, facts, json!({ "takes": both }));
    let dir = folder("twice");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let same = compared(&dir.0, &all);
    assert_eq!(
        (differ(&same), &same["files"]["none"]),
        ((0, 0), &json!([])),
        "{same}"
    );
    let b = Brain::open(&dir.0).unwrap();
    changes(&b, |t| {
        t.replace(&open, "")
            .replace("| 2 | Good | bet | world | 0.9 | 2026-01 | chat |\n", "")
    });
    let now = b.records.store().snapshot().unwrap();
    assert_eq!(now.unchecked().facts_of(3).unwrap(), [12]);
    let left = now.unchecked().children::<Take>(3).unwrap();
    assert_eq!(left.iter().map(|t| t.0).collect::<Vec<_>>(), [6]);
}

/// A take as the other database has it: its number there, whether it's active, and the row of its page.
fn take(id: u64, n: u64, active: bool, weight: f64) -> Value {
    json!([id, { "claim": "Good", "kind": "bet", "holder": "world", "weight": weight, "since": "2026-01", "active": active,
        "kept": { "postgres": format!("{{\"id\": {id}, \"row_num\": {n}}}") } }])
}
fn take_row(n: u64, weight: f64) -> String {
    format!("| {n} | Good | bet | world | {weight} | 2026-01 | chat |\n")
}
fn ids<T>(rows: Vec<(u64, T)>) -> Vec<u64> {
    rows.into_iter().map(|r| r.0).collect()
}

#[test]
fn a_row_that_is_not_surely_the_files_stays_when_the_file_changes() {
    // The other database hasn't read #2 and #3 of the facts and #2 of the takes out of the file yet, and what it has says the same.
    let (two, three) = (row(2, "It rains", "world"), row(3, "It rains", "world"));
    let ended = three.replace("It rains", "~~It rains~~");
    for (name, facts_there, in_file) in [
        (
            "open",
            vec![on_plan(12, 1, "It rains", "world")],
            two.clone(),
        ),
        (
            "unread",
            vec![on_plan(12, 1, "It rains", "private")],
            two.clone(),
        ),
        (
            "greedy",
            vec![
                on_plan(12, 1, "It rains", "private"),
                on_plan(13, 3, "It rains", "world"),
            ],
            format!("{two}{ended}"),
        ),
    ] {
        let file = format!(
            "The plan.\n\n{HEAD}{in_file}{FOOT}{}",
            takes(&take_row(2, 0.9))
        );
        let mut facts = facts_there;
        for f in facts.iter_mut().skip(1) {
            f["fact"]["fact"]["expired_at"] = "2025-01-01".into();
        }
        let more = json!({ "takes": [take(6, 1, false, 0.9)] });
        let all = with_tables(&file, &file, facts, more);
        let dir = folder(name);
        let (_, why, ok) = run("copy", &dir.0, &all);
        assert!(ok, "{why}");
        let b = Brain::open(&dir.0).unwrap();
        changes(&b, |t| t.replace("The plan.", "The new plan."));
        changes(&b, |t| {
            t.replace(&in_file, "").replace(&take_row(2, 0.9), "")
        });
        let now = b.records.store().snapshot().unwrap();
        assert_eq!(now.unchecked().facts_of(3).unwrap(), [12], "{name}");
        assert_eq!(ids(now.unchecked().children::<Take>(3).unwrap()), [6]);
    }
}

#[test]
fn a_new_take_with_the_words_of_an_older_one_is_there() {
    let file = format!("The plan.{}", takes(&take_row(2, 0.9)));
    let more = json!({ "takes": [take(6, 1, false, 0.9), take(7, 2, true, 0.9)] });
    let dir = folder("anew");
    let (_, why, ok) = run("copy", &dir.0, &with_tables(&file, &file, vec![], more));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    changes(&b, |t| t.replace(&take_row(2, 0.9), ""));
    changes(&b, |t| {
        t.replace(
            "<!--- gbrain:takes:end",
            &format!("{}<!--- gbrain:takes:end", take_row(3, 0.8)),
        )
    });
    let now = b.records.store().snapshot().unwrap();
    let there = now.unchecked().children::<Take>(3).unwrap();
    let there: Vec<_> = there.iter().map(|t| (t.1.active, t.1.weight)).collect();
    assert_eq!(there, [(false, 0.9), (true, 0.8)]);
    // It ends as the older one did, but for the day.
    changes(&b, |t| {
        t.replace(
            &take_row(3, 0.8),
            "| 3 | ~~Good~~ | bet | world | 0.9 | 2026-01 → 2026-06 | mail |\n",
        )
    });
    let now = b.records.store().snapshot().unwrap();
    let there = now.unchecked().children::<Take>(3).unwrap();
    let there: Vec<_> = there.iter().map(|t| (t.1.active, &*t.1.until)).collect();
    assert_eq!(there, [(false, ""), (false, "2026-06")]);
}

#[test]
fn a_row_that_is_edited_while_its_twin_goes_is_still_itself() {
    // Two people said it.
    let second = row(2, "It rains", "world")
        .replace("chat", "mail")
        .replace("1.0", "0.8");
    let twins = format!("{}{second}", row(1, "It rains", "world"));
    let both = format!("{}{}", take_row(1, 0.9), take_row(2, 0.8));
    let file = format!("The plan.\n\n{HEAD}{twins}{FOOT}{}", takes(&both));
    let facts = vec![
        on_plan(12, 1, "It rains", "world"),
        on_plan(13, 2, "It rains", "world"),
    ];
    let more = json!({ "takes": [take(6, 1, true, 0.9), take(7, 2, true, 0.8)] });
    let dir = folder("twins");
    let (_, why, ok) = run("copy", &dir.0, &with_tables(&file, &file, facts, more));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let ids = |b: &Brain| {
        let now = b.records.store().snapshot().unwrap();
        let takes = now.unchecked().children::<Take>(3).unwrap();
        let takes = takes.into_iter().map(|t| {
            let kept = t.1.kept["postgres"].as_str().unwrap().to_string();
            (kept.replace("\"row_num\"", "row"), t.1.weight)
        });
        (
            now.unchecked().facts_of(3).unwrap(),
            takes.collect::<Vec<_>>(),
        )
    };
    let (six, seven) = ("{\"id\": 6, row: 1}", "{\"id\": 7, row: 2}");
    // Each says now what the other said before.
    let first = row(1, "It rains", "world");
    let mixed = format!(
        "{}{}",
        first.replace("1.0", "0.6"),
        second.replace("0.8", "1.0")
    );
    changes(&b, |t| {
        t.replace(&twins, &mixed)
            .replace(&both, &format!("{}{}", take_row(1, 0.7), take_row(2, 0.9)))
    });
    let both = format!("{}{}", take_row(1, 0.7), take_row(2, 0.9));
    let (facts, takes) = ids(&b);
    assert_eq!(facts, [12, 13]);
    assert_eq!(takes, [(six.into(), 0.7), (seven.into(), 0.9)]);
    changes(&b, |t| {
        t.replace(&mixed, &second.replace("0.8", "0.6"))
            .replace(&both, &take_row(2, 0.7))
    });
    assert_eq!(ids(&b), (vec![13], vec![(seven.into(), 0.7)]));
}

#[test]
fn what_is_written_next_to_a_copied_row_is_there_and_stays_when_that_goes() {
    let (first, second) = (
        row(1, "It rains", "world"),
        row(2, "It rains", "world").replace("chat", "mail"),
    );
    let file = format!(
        "The plan.\n\n{HEAD}{first}{FOOT}{}",
        takes(&take_row(1, 0.9))
    );
    let more = json!({ "takes": [take(6, 1, true, 0.9)],
        "links": [[4, { "to_slug": "companies/acme-example", "kind": "works_at", "source": "manual", "context": "Advisor", "kept": { "postgres": "{\"id\": 4}" } }]] });
    let facts = vec![on_plan(12, 1, "It rains", "world")];
    let dir = folder("next");
    let (_, why, ok) = run("copy", &dir.0, &with_tables(&file, &file, facts, more));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let theirs = take_row(2, 0.9).replace("chat", "mail");
    let links = "\n\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n| companies/acme-example | works_at | manual | 2026-01-01 | 2026-06-01 | Rejoined |\n<!--- gbrain:links:end -->";
    changes(&b, |t| {
        t.replace(&first, &format!("{first}{second}"))
            .replace(&take_row(1, 0.9), &format!("{}{theirs}", take_row(1, 0.9)))
            .replace(
                "<!--- gbrain:takes:end -->",
                &format!("<!--- gbrain:takes:end -->{links}"),
            )
    });
    let now = b.records.store().snapshot().unwrap();
    let there = now.unchecked().children::<Link>(3).unwrap();
    let there: Vec<_> = there.iter().map(|l| (&*l.1.context, &*l.1.start)).collect();
    assert_eq!(there, [("Advisor", ""), ("Rejoined", "2026-01-01")]);
    changes(&b, |t| t.replace(&first, "").replace(&take_row(1, 0.9), ""));
    let now = b.records.store().snapshot().unwrap();
    let left = now.unchecked().facts_of(3).unwrap();
    assert_eq!(left.len(), 1);
    let fact = now.read_fact(&Caller::local(), left[0]).unwrap().unwrap();
    assert_eq!(fact.kept["source"], "mail");
    let left = now.unchecked().children::<Take>(3).unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].1.kept["source"], "mail");
}

/// Postgres has the days in a table of their own, and a copied link has none.
#[test]
fn a_copied_link_ends_when_it_did_until_its_line_says_something_else() {
    let line = |kind: &str, from: &str, until: &str| {
        format!("| companies/acme-example | {kind} | manual | {from} | {until} | |\n")
    };
    let (works, board) = (
        line("works_at", "2020-02-01", "2025-06-30"),
        line("yc_partner", "", "2025-01-31"),
    );
    let text = format!(
        "The plan.\n\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n{works}{board}<!--- gbrain:links:end -->"
    );
    let link = |id: u64, kind: &str| json!([id, { "to": 8, "kind": kind, "source": "manual", "origin": 3, "kept": { "postgres": format!("{{\"id\": {id}}}") } }]);
    // The last one isn't in the file, and neither are its days.
    let links = json!([link(4, "works_at"), link(5, "yc_partner"), [6, { "to": 8, "kind": "advises", "source": "manual", "kept": { "postgres": "{\"id\": 6}" } }]]);
    let turn = |kind: &str, what: &str, on: &str, origin: Value| {
        json!({ "to_page_id": 8, "link_type": kind, "kind": what, "occurred_on": on, "producer": "manual", "created_at": "2026-01-01", "origin_page_id": origin, "link_source": if origin.is_null() { Value::Null } else { "manual".into() } }).to_string()
    };
    let turns = [
        turn("works_at", "start", "2020-02-01", 3.into()),
        turn("works_at", "end", "2025-06-30", 3.into()),
        turn("yc_partner", "end", "2025-01-31", 3.into()),
        turn("advises", "end", "2024-12-31", Value::Null),
    ];
    let mut all = with_tables(&text, &text, Vec::new(), json!({ "links": links }));
    all[5]["page"]["page"]["kept"]["rows"] = json!({ "link_transitions": turns });
    all.insert(6, page(8, "companies/acme-example", false, "Acme."));
    let dir = folder("ended");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let stand = || {
        let ask = links::Backlinks {
            slug: "companies/acme-example".into(),
            all: true,
            limit: 9,
            ..links::Backlinks::default()
        };
        let told = b
            .links(Caller::local, &links::Ask::Backlinks(ask))
            .unwrap()
            .1;
        let one = |r: &Value| {
            format!(
                "{} {} {} {}",
                r["link_type"], r["status"], r["stints"][0]["from"], r["stints"][0]["until"]
            )
            .replace('"', "")
        };
        told.rows.iter().map(one).collect::<Vec<_>>()
    };
    let rest = [
        "advises ended null 2024-12-31",
        "yc_partner ended null 2025-01-31",
    ];
    let ended = "works_at ended 2020-02-01 2025-06-30";
    assert_eq!(stand(), [rest[0], ended, rest[1]]);
    changes(&b, |t| t.replace("The plan.", "The new plan."));
    assert_eq!(stand(), [rest[0], ended, rest[1]]);
    // He came back, and the line has no end any more.
    changes(&b, |t| {
        t.replace(&works, &line("works_at", "2020-02-01", ""))
    });
    assert_eq!(stand(), [rest[0], "works_at live 2020-02-01 null", rest[1]]);
    changes(&b, |t| t.replace(&board, ""));
    assert_eq!(stand(), [rest[0], "works_at live 2020-02-01 null"]);
}

/// Another page says the same of the two, and a field does, too. Neither is the line in the table.
#[test]
fn a_line_that_goes_takes_only_its_own_copied_link_and_days_along() {
    let company = "companies/acme-example";
    let line = format!("| {company} | works_at | manual | | 2025-06-30 | |\n");
    let text = format!(
        "The plan.\n\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n{line}<!--- gbrain:links:end -->"
    );
    let link = |id: u64, source: &str, origin: u64| json!([id, { "to": 8, "kind": "works_at", "source": source, "origin": origin, "kept": { "postgres": format!("{{\"id\": {id}}}") } }]);
    let mut all = with_tables(
        &text,
        &text,
        Vec::new(),
        json!({ "links": [link(4, "manual", 9), link(5, "manual", 3), link(6, "frontmatter", 3)] }),
    );
    let turn = json!({ "to_page_id": 8, "link_type": "works_at", "kind": "end", "occurred_on": "2025-06-30", "producer": "manual", "created_at": "2026-01-01", "origin_page_id": 3, "link_source": null });
    all[5]["page"]["page"]["kept"]["rows"] = json!({ "link_transitions": [turn.to_string()] });
    all.insert(6, page(9, "notes/other", false, "Another."));
    all.insert(6, page(8, company, false, "Acme."));
    let dir = folder("only-its-own");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let there = || {
        let now = b.records.store().snapshot().unwrap();
        let links = now.unchecked().children::<Link>(3).unwrap();
        (
            links.iter().map(|l| l.0).collect::<Vec<_>>(),
            now.read_turns(&Caller::local(), 3).unwrap().len(),
        )
    };
    assert_eq!(there(), (vec![4, 5, 6], 1));
    changes(&b, |t| t.replace(&line, ""));
    assert_eq!(there(), (vec![4, 6], 0));
}

/// The page names the company in a field and in its text, and the same thing happened by mail, in a chat and in a calendar that no file has.
#[test]
fn a_copied_row_goes_with_its_own_line_and_not_with_one_like_it() {
    let company = "companies/acme-example";
    let text = format!("The start.\n\nFounded [[{company}]].");
    let entries = "- **2026-01-02** | chat — Met.\n- **2026-01-02** | mail — Met.";
    let field = format!("company: {company}\n");
    let its_file = file(
        "notes/plan",
        false,
        &format!("{text}\n\n---\n\n{entries}"),
        &field,
    )
    .replace("type: note", "type: person");
    let link = |id: u64, kind: &str, source: &str| json!([id, { "to_slug": company, "kind": kind, "source": source, "kept": { "postgres": format!("{{\"id\": {id}}}") } }]);
    let entry = |id: u64, source: &str| json!([id, { "date": "2026-01-02", "summary": "Met.", "source": source, "kept": { "postgres": format!("{{\"id\": {id}}}") } }]);
    let more = json!({
        "file": its_file,
        "body": { "truth": text, "timeline": entries, "open": [text, entries] },
        "links": [link(4, "founded", "markdown"), link(5, "works_at", "frontmatter")],
        "entries": [entry(6, "calendar"), entry(7, "mail"), entry(8, "chat")],
    });
    let mut all = with_tables(&text, &text, vec![], more);
    let page = all.iter_mut().find_map(|l| l.get_mut("page")).unwrap();
    page["page"]["kind"] = "person".into();
    page["page"]["frontmatter"] = format!("{{\"rating\": 7, \"company\": \"{company}\"}}").into();
    let dir = folder("its-own-line");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let there = || {
        let now = b.records.store().snapshot().unwrap();
        let links = now.unchecked().children::<Link>(3).unwrap();
        let entries = now.unchecked().children::<TimelineEntry>(3).unwrap();
        let links = links.into_iter().map(|l| (l.1.kind, l.1.kept));
        let entries = entries.into_iter().map(|e| (e.1.source, e.1.kept));
        let all = links.chain(entries).map(|(what, kept)| {
            let id = kept["postgres"].as_str().unwrap_or_default().to_string();
            format!("{what} {id}")
        });
        let mut all: Vec<String> = all.collect();
        all.sort();
        all
    };
    let founded = "founded {\"id\": 4}";
    let (calendar, mail) = ("calendar {\"id\": 6}", "mail {\"id\": 7}");
    changes(&b, |t| t.replace("The start.", "The beginning."));
    assert_eq!(
        there(),
        [
            calendar,
            "chat {\"id\": 8}",
            founded,
            mail,
            "works_at {\"id\": 5}"
        ]
    );
    changes(&b, |t| {
        t.replace(&field, "")
            .replace("- **2026-01-02** | chat — Met.\n", "")
    });
    assert_eq!(there(), [calendar, founded, mail]);
}

/// The other database had it from the text by the name that the field gives it here.
#[test]
fn a_copied_link_that_a_field_says_too_is_there_once() {
    let company = "companies/acme-example";
    let text = format!("The start.\n\nSee [[{company}]].");
    let field = format!("company: {company}\n");
    let its_file = file("notes/plan", false, &text, &field).replace("type: note", "type: person");
    let link = json!([4, { "to_slug": company, "kind": "works_at", "source": "markdown", "kept": { "postgres": "{\"id\": 4}" } }]);
    let more = json!({ "file": its_file, "links": [link] });
    let mut all = with_tables(&text, &text, vec![], more);
    let page = all.iter_mut().find_map(|l| l.get_mut("page")).unwrap();
    page["page"]["kind"] = "person".into();
    page["page"]["frontmatter"] = format!("{{\"rating\": 7, \"company\": \"{company}\"}}").into();
    let dir = folder("said-twice");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    changes(&b, |t| t.replace("The start.", "The beginning."));
    let now = b.records.store().snapshot().unwrap();
    let links = now.unchecked().children::<Link>(3).unwrap();
    let mut kinds: Vec<_> = links.iter().map(|l| (&*l.1.kind, l.0)).collect();
    kinds.retain(|k| k.0 == "works_at");
    assert_eq!(kinds, [("works_at", 4)]);
}

#[test]
fn a_copy_of_an_older_release_says_that_it_needs_a_new_one() {
    let dir = copied("older");
    // Those had no files.
    std::fs::remove_file(dir.0.join("sources.json")).unwrap();
    let b = Brain::open(&dir.0).unwrap();
    for name in ["get_page", "put_page", "remember"] {
        let key = serde_json::from_value(json!({})).unwrap();
        let ask = json!({ "slug": "people/alice-example", "content": "x", "fact": "x" });
        let said = b.command(Caller::local(), key, name, &ask).unwrap();
        assert_eq!(
            said["refused"]["code"], "engine_capability_missing",
            "{name}"
        );
    }
}

/// The older kind of backup has what the repositories don't, and a copy has rows that neither would bring back.
#[test]
fn a_copy_makes_no_backup_that_would_leave_something_out() {
    let dir = copied("backup");
    let to = dir.0.join("backup-file");
    let why = Brain::open(&dir.0).unwrap().back_up(&to).unwrap_err().to_string();
    assert!(why.contains("back up the whole folder"), "{why}");
    assert!(!to.exists());
}

/// Rows that only came with the copy, private ones among them, pages with their numbers, embeddings and what was saved since.
#[test]
fn a_backup_of_a_copy_brings_everything_back() {
    let (dir, to) = (copied("whole"), folder("whole-backups"));
    let new = folder("whole-new");
    let said = |args: &[&str]| {
        let out = Command::new(PROGRAM).args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    let [old, to, new] = [&dir, &to, &new].map(|f| f.0.to_str().unwrap());
    let done = said(&["backup", old, "--to", to]);
    assert!(done["repositories_not_in_it"].is_null(), "{done}");
    // Nothing is left of it.
    std::fs::remove_dir_all(old).unwrap();
    let back = said(&["restore", new, "--from", to]);
    assert_eq!(back["embeddings_missing"]["model_4"]["passages"], 0, "{back}");
    let is = compared(Path::new(new), &brain());
    assert_eq!(differ(&is), (0, 0), "{is}");
    let status = &back["status"]["sources"];
    assert!(status["s"]["trouble"].is_null() && status["hers"]["trouble"].is_null(), "{back}");
    // The same in its place, with the repositories in its folder as they are now.
    let again = said(&["restore", new, "--from", to, "--replace"]);
    assert_eq!(again["repositories"][0]["is"], "as_it_was", "{again}");
    let is = compared(Path::new(new), &brain());
    assert_eq!(differ(&is), (0, 0), "{is}");
    std::fs::remove_dir_all(again["was_there"].as_str().unwrap()).unwrap();
    // It's a copy still, that can be moved back.
    let (_, why, ok) = run("back", Path::new(new), &[]);
    assert!(ok || !why.contains("not_a_copy"), "{why}");
}

const TABLE: &str = "\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | She plays the tuba | fact | 1.0 | world | medium | 2024-01-02 |  | chat |  |\n<!--- gbrain:facts:end -->\n";
const MOVED: &str = "people/zoe-example";
const COMPANY: &str = "companies/widget-co";

/// The row of a copied fact doesn't say that it was forgotten if it was closed before.
#[test]
fn a_closed_fact_of_a_copy_that_was_forgotten_since_a_backup_stays_so() {
    let (dir, to) = (folder("closed"), folder("closed-backups"));
    let said = |args: &[&str]| {
        let out = Command::new(PROGRAM).args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    let end = "<!--- gbrain:facts:end -->";
    let text = format!("The plan.\n\n{HEAD}| 1 | ~~The deal is off~~ | fact | 1.0 | world | medium |  | 2026-01-05 | chat | superseded by #2 |\n{}{end}", row(2, "The deal is on", "world"));
    let mut off = on_plan(12, 1, "The deal is off", "world");
    off["fact"]["fact"].as_object_mut().unwrap().extend(json!({ "valid_until": "2026-01-05", "expired_at": "2026-01-05", "superseded_by": 13 }).as_object().unwrap().clone());
    let mut all = with_tables(&text, &text, vec![off, on_plan(13, 2, "The deal is on", "world")], json!({}));
    let at = all.iter().position(|l| l["page"].is_object()).unwrap();
    let mut one = page(3, "notes/plan", true, &text);
    one["page"]["file"] = file("notes/plan", true, &text, "").into();
    all[at] = one;
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let [old, to] = [&dir, &to].map(|f| f.0.to_str().unwrap());
    said(&["backup", old, "--to", to]);
    let b = Brain::open(&dir.0).unwrap();
    let a = said_by(&b, "alice", "forget", json!({ "id": id_now(&b, 12), "request_id": "forget" }));
    assert_eq!(a["answer"]["expired"], true, "{a}");
    drop(b);
    let back = said(&["restore", old, "--from", to, "--replace"]);
    let was = PathBuf::from(back["was_there"].as_str().unwrap());
    let b = Brain::open(&dir.0).unwrap();
    let a = said_by(&b, "alice", "remember", json!({ "fact": "The deal is off", "entity": "notes/plan", "provenance": "chat", "visibility": "private", "request_id": "r" }));
    assert!(a["refused"]["message"].as_str().is_some_and(|m| m.contains("fact_withdrawn")), "{a} {back}");
    drop(b);
    std::fs::remove_dir_all(was).unwrap();
    assert_eq!((&back["forgotten_since"]["facts"], &back["forgotten_since"]["facts_about"]), (&json!(1), &json!(["s/notes/plan"])), "{back}");
    // What was forgotten before the backup isn't forgotten once more.
    said(&["backup", old, "--to", to]);
    let back = said(&["restore", old, "--from", to, "--replace"]);
    std::fs::remove_dir_all(back["was_there"].as_str().unwrap()).unwrap();
    assert_eq!((&back["forgotten_since"]["facts"], &back["forgotten_since"]["perhaps_forgotten"]), (&json!(0), &json!([])), "{back}");
}

/// While its page was private, a fact was forgotten that is open again with the page. The withdrawal was for those who could read it then.
#[test]
fn a_closed_fact_of_a_copy_that_was_forgotten_while_its_page_was_private_stays_so() {
    let (dir, to) = (folder("shut"), folder("shut-backups"));
    let said = |args: &[&str]| {
        let out = Command::new(PROGRAM).args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    let text = format!("The plan.\n\n{HEAD}| 1 | ~~The deal is off~~ | fact | 1.0 | world | medium |  | 2026-01-05 | chat | superseded by #2 |\n{}<!--- gbrain:facts:end -->", row(2, "The deal is on", "world"));
    let mut off = on_plan(12, 1, "The deal is off", "world");
    off["fact"]["fact"].as_object_mut().unwrap().extend(json!({ "valid_until": "2026-01-05", "expired_at": "2026-01-05", "superseded_by": 13 }).as_object().unwrap().clone());
    let all = with_tables(&text, &text, vec![off, on_plan(13, 2, "The deal is on", "world")], json!({}));
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let [old, to] = [&dir, &to].map(|f| f.0.to_str().unwrap());
    said(&["backup", old, "--to", to]);
    let row = |b: &Brain| {
        let page = said_by(b, "alice", "get_page", json!({ "slug": "notes/plan", "include_content": true }));
        let text = page["answer"]["content"].as_str().unwrap_or_else(|| panic!("{page}"));
        text.lines().find(|l| l.starts_with("| 1 |")).unwrap().to_owned()
    };
    let b = Brain::open(&dir.0).unwrap();
    assert!(!row(&b).contains("forgotten:"), "{}", row(&b));
    // Git gets nothing of it before the brain is restored.
    let lock = dir.0.join("files/s/.git/index.lock");
    std::fs::write(&lock, "").unwrap();
    changes(&b, |t| t.replacen("rating: 7\n", "rating: 7\nvisibility: private\n", 1));
    let a = said_by(&b, "alice", "forget", json!({ "id": id_now(&b, 12), "request_id": "forget" }));
    assert_eq!(a["answer"]["expired"], true, "{a}");
    changes(&b, |t| t.replacen("visibility: private\n", "visibility: world\n", 1));
    let was = row(&b);
    assert!(was.contains("forgotten:"), "{was}");
    drop(b);
    std::fs::remove_file(lock).unwrap();
    let back = said(&["restore", old, "--from", to, "--replace"]);
    std::fs::remove_dir_all(back["was_there"].as_str().unwrap()).unwrap();
    let b = Brain::open(&dir.0).unwrap();
    assert!(row(&b).contains("forgotten:"), "{} {back}", row(&b));
    assert_eq!((&back["forgotten_since"]["facts"], &back["forgotten_since"]["private"]), (&json!(1), &json!([])), "{back}");
}

/// Two open sources, one that is Alice's alone and one for the brain's owner only, who is Alice too. A page in `from` with something of each kind in its file and beside it.
fn brain_with(from: &str) -> Vec<Value> {
    let text = format!("Zoe works at [[{COMPANY}]].");
    let entry = "- **2026-01-02** | Met.";
    let mut one = page(3, MOVED, false, &text);
    let p = &mut one["page"];
    p["page"]["source"] = from.into();
    p["open"] = (from == "s").into();
    p["file"] = file(
        MOVED,
        false,
        &format!("{text}\n{TABLE}\n---\n\n{entry}"),
        "",
    )
    .into();
    p["body"] = json!({ "truth": format!("{text}\n{TABLE}").trim_end(), "timeline": entry });
    p["versions"] = json!([
        [7, true, { "title": "Zoe", "frontmatter": "{\"visibility\": \"private\"}", "truth": "A secret.", "kept": { "postgres": "{}" } }],
        [9, from != "s", { "title": "Zoe", "frontmatter": "{}", "truth": "Zoe, once.", "kept": { "postgres": "{\"id\": 9}" } }]]);
    p["links"] = json!([
        [4, { "to": 8, "kind": "mentions", "source": "markdown", "created_at": "2025-01-01", "kept": { "postgres": "{\"id\": 4}" } }],
        [5, { "to": 8, "kind": "founded", "source": "manual", "context": "by hand", "kept": { "postgres": "{\"id\": 5}" } }],
        [6, { "to_slug": "nobody/yet", "kind": "knows", "source": "manual", "kept": { "postgres": "{\"id\": 6}" } }]]);
    p["entries"] = json!([
        [2, { "date": "2026-01-02", "summary": "Met.", "created_at": "2026-01-03", "kept": { "postgres": "{\"id\": 2}" } }],
        [3, { "date": "2026-02-02", "summary": "Only a row.", "kept": { "postgres": "{\"id\": 3}" } }]]);
    p["takes"] = json!([[6, { "claim": "Good.", "kind": "opinion", "holder": "world", "weight": 0.7, "active": true, "kept": { "postgres": "{\"id\": 6}" } }]]);
    let mut company = page(8, COMPANY, false, "Widgets.");
    company["page"]["page"]["source"] = from.into();
    company["page"]["open"] = (from == "s").into();
    let fact = |id: u64, text: &str, visibility: &str, in_file: bool, more: Value| {
        let mut f = json!({ "source": from, "page": 3, "about": 3, "subject": MOVED, "on": MOVED, "text": text, "kind": "fact", "visibility": visibility,
            "confidence": 1.0, "in_file": in_file, "created_at": "2024-02-02", "kept": { "postgres": format!("{{\"id\": {id}}}") } });
        f.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        json!({ "fact": { "id": id, "open": visibility == "world" && from == "s", "fact": f } })
    };
    let mut all = vec![
        begin(),
        json!({ "settings": { "owner": "alice" } }),
        json!({ "source": { "id": "s" } }),
        json!({ "source": { "id": "t" } }),
        json!({ "source": { "id": "ours", "private_to": "alice" } }),
        json!({ "source": { "id": "hers", "owner_only": true } }),
        json!({ "member": { "id": "alice", "email": "alice@example.com" } }),
        json!({ "member": { "id": "bob" } }),
        one,
        company,
        fact(
            12,
            "She plays the tuba",
            "world",
            true,
            json!({ "valid_from": "2024-01-02" }),
        ),
        fact(13, "She wants to leave", "private", false, json!({})),
        fact(
            14,
            "She lived in Oslo",
            "world",
            false,
            json!({ "expired_at": "2025-01-01", "superseded_by": 12 }),
        ),
        fact(15, "She lives in Bergen", "world", false, json!({})),
        json!({ "end": {} }),
    ];
    for (id, source) in [(11, "ours"), (10, "t"), (9, "s")] {
        let mut other = page(id, "notes/other", false, "Another.");
        other["page"]["page"]["source"] = source.into();
        other["page"]["open"] = (source != "ours").into();
        all.insert(10, other);
    }
    all
}
/// The company that its links lead to is in a source that others read.
fn known_company(mut all: Vec<Value>) -> Vec<Value> {
    let its = |l: &&mut Value| l["page"]["id"] == 8;
    let one = &mut all.iter_mut().find(its).unwrap()["page"];
    one["page"]["source"] = "s".into();
    one["open"] = true.into();
    all
}
/// All that is known of the page, but for where it is and when that was saved. With what it says in `source` alone.
fn all_of_it(b: &Brain, source: &str) -> Value {
    let now = b.records.store().snapshot().unwrap();
    let r = now.unchecked();
    let id = r.page_at(source, MOVED).unwrap().expect(source);
    let facts = r.facts_of(id).unwrap().into_iter().map(|n| {
        let mut f = r.get::<Fact>(n, 0).unwrap().unwrap();
        assert_eq!(std::mem::take(&mut f.source), source);
        f.updated_lsn = 0;
        json!([n, f])
    });
    let page = r.get::<Page>(id, 0).unwrap().unwrap();
    json!({
        "page": id, "kept": page.kept, "links": r.children::<Link>(id).unwrap(), "takes": r.children::<Take>(id).unwrap(), "facts": facts.collect::<Vec<_>>(),
        "entries": r.children::<TimelineEntry>(id).unwrap(), "versions": r.children::<Version>(id).unwrap(),
    })
}
fn goes(b: &Brain, from: &str, to: &str, open: bool, more: &Value) -> Value {
    // `more` can name another page.
    let mut ask = json!({ "slug": MOVED, "source_id": from, "to": to, "open": open });
    ask.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let key = serde_json::from_value(json!({})).unwrap();
    b.command(Caller::local(), key, "move_page", &ask).unwrap()
}
fn moves(b: &Brain, from: &str, to: &str, open: bool) {
    let seen = goes(b, from, to, open, &json!({ "preview": true }));
    let was = &seen["answer"]["was"]["revision"];
    let done = goes(
        b,
        from,
        to,
        open,
        &json!({ "expected_revision": was, "request_id": format!("{from}-{to}-{open}") }),
    );
    assert_eq!(done["answer"]["status"], "moved", "{seen} {done}");
}
/// What Bob gets of the page: of its versions, its facts, takes, entries and links.
fn bobs(b: &Brain, source: &str) -> Value {
    let bob = Caller {
        member: Some("bob".into()),
        ..Caller::default()
    };
    let now = b.records.store().snapshot().unwrap();
    let id = now
        .unchecked()
        .page_at(source, MOVED)
        .unwrap()
        .expect(source);
    let facts = now.read_facts(&bob, id, usize::MAX).unwrap().items;
    json!({
        "page": now.read_page(&bob, id).unwrap().is_some(),
        "versions": now.read_versions(&bob, id).unwrap().iter().map(|v| &v.1.truth).filter(|t| !t.starts_with("Zoe works at")).collect::<Vec<_>>(),
        "facts": facts.iter().map(|f| &f.1.text).collect::<Vec<_>>(),
    })
}

#[test]
fn a_page_of_a_copy_goes_to_another_source_with_all_that_came_with_it() {
    for (from, to, open) in [
        ("s", "t", false),
        ("s", "ours", false),
        ("s", "hers", false),
        ("ours", "s", true),
        ("ours", "s", false),
        ("hers", "s", true),
        ("hers", "s", false),
    ] {
        let what = format!("{from}-{to}-{open}");
        let dir = folder(&format!("move-{what}"));
        let (_, why, ok) = run("copy", &dir.0, &brain_with(from));
        assert!(ok, "{why}");
        let same = compared(&dir.0, &brain_with(from));
        assert_eq!(
            (differ(&same), &same["files"]["none"]),
            ((0, 0), &json!([])),
            "{same}"
        );
        let before = {
            let b = Brain::open(&dir.0).unwrap();
            let before = all_of_it(&b, from);
            moves(&b, from, to, open);
            before
        };
        for again in [false, true] {
            let b = Brain::open(&dir.0).unwrap();
            let mut want = before.clone();
            if from != "s" {
                // What only Alice could read stays hers, unless the file says it.
                want["versions"][1][1]["frontmatter"]["visibility"] = "private".into();
                for f in want["facts"].as_array_mut().unwrap() {
                    if f[1]["in_file"] != true {
                        f[1]["visibility"] = "private".into();
                    }
                }
                want["kept"]["private"] = true.into();
                for part in ["links", "entries", "takes"] {
                    for row in want[part].as_array_mut().unwrap() {
                        if row[1]["stays"] == true {
                            row[1]["kept"]["private"] = true.into();
                        }
                    }
                }
            }
            let mut now = all_of_it(&b, to);
            // What it said before may be spaced in another way than its file.
            now["versions"].as_array_mut().unwrap().truncate(2);
            for part in [
                "page", "kept", "links", "entries", "takes", "facts", "versions",
            ] {
                assert_eq!(now[part], want[part], "{what} {again} {part}");
            }
            assert_eq!(
                b.records
                    .store()
                    .snapshot()
                    .unwrap()
                    .unchecked()
                    .page_at(from, MOVED)
                    .unwrap(),
                None
            );
            let read = match &*what {
                "s-t-false" => {
                    json!({ "page": true, "versions": ["Zoe, once."], "facts": ["She plays the tuba", "She lived in Oslo", "She lives in Bergen"] })
                }
                "ours-s-true" | "hers-s-true" => {
                    json!({ "page": true, "versions": [], "facts": ["She plays the tuba"] })
                }
                _ => json!({ "page": false, "versions": [], "facts": [] }),
            };
            assert_eq!(bobs(&b, to), read, "{what} {again}");
            drop(b);
        }
        // And back again.
        let b = Brain::open(&dir.0).unwrap();
        let mut now_versions = all_of_it(&b, to)["versions"].as_array().unwrap()[..2].to_vec();
        if ["ours", "hers"].contains(&to) {
            now_versions[1][1]["frontmatter"]["visibility"] = "private".into();
        }
        moves(&b, to, from, false);
        assert_eq!(
            all_of_it(&b, from)["versions"].as_array().unwrap()[..2],
            now_versions,
            "{what}"
        );
        assert_eq!(
            all_of_it(&b, from)["facts"].as_array().unwrap().len(),
            4,
            "{what}"
        );
        let words = in_git(&dir.0, "s") + &in_git(&dir.0, "t");
        for word in [
            "wants to leave",
            "A secret",
            "once",
            "Oslo",
            "Bergen",
            "Only a row",
        ] {
            assert!(!words.contains(word), "{what} {word}");
        }
    }
}

/// One that only Alice could read is no version that everybody reads once she opens the page.
#[test]
fn what_a_page_said_in_a_private_source_stays_private_when_it_is_opened_later() {
    for from in ["ours", "hers"] {
        for marked in [true, false] {
            stays_private_when_opened_later(from, marked);
        }
    }
}
/// How many of the rows that no file has Alice and Bob see, and the entry that the file has.
fn rows_seen(b: &Brain) -> [[usize; 3]; 2] {
    let bob = Caller {
        member: Some("bob".into()),
        ..Caller::default()
    };
    let now = b.records.store().snapshot().unwrap();
    [Caller::local(), bob].map(|c| {
        let links = now.read_links(&c, 3, Way::From, &[], 99).unwrap().items;
        [
            links.iter().filter(|l| l.1.kind == "founded").count(),
            now.read_entries(&c, 3).unwrap().len(),
            now.read_takes(&c, 3).unwrap().len(),
        ]
    })
}
/// `marked`: the other database already showed them to the owner alone. If not, they were open only because nobody else was in the source.
fn stays_private_when_opened_later(from: &str, marked: bool) {
    let dir = folder(&format!("move-opened-{from}-{marked}"));
    let mut all = known_company(brain_with(from));
    let its = |l: &&mut Value| l["page"]["id"] == 3;
    let one = &mut all.iter_mut().find(its).unwrap()["page"];
    for (rows, n) in [("links", 1), ("entries", 1), ("takes", 0)] {
        if marked {
            one[rows][n][1]["kept"]["private"] = true.into();
        }
    }
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    moves(&b, from, "s", false);
    let ask = |name: &str, more: Value| {
        let mut ask = json!({ "slug": MOVED, "source_id": "s" });
        ask.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        b.command(
            Caller::local(),
            serde_json::from_value(json!({})).unwrap(),
            name,
            &ask,
        )
        .unwrap()
    };
    let page = ask("get_page", json!({ "include_content": true }));
    let text = page["answer"]["content"].as_str().unwrap();
    assert!(text.contains("visibility: private"), "{page}");
    let open = text
        .replace("visibility: private", "visibility: world")
        .replace("Zoe works at", "Zoe left");
    let put = ask(
        "put_page",
        json!({ "content": open, "expected_revision": page["answer"]["revision"], "request_id": "open" }),
    );
    let all = bobs(&b, "s");
    assert_eq!(
        (&all["page"], &all["facts"]),
        (&json!(true), &json!(["She plays the tuba"])),
        "{put}"
    );
    let bob = Caller {
        member: Some("bob".into()),
        ..Caller::default()
    };
    let now = b.records.store().snapshot().unwrap();
    assert_eq!(now.read_versions(&bob, 3).unwrap(), []);
    assert_eq!(rows_seen(&b), [[1, 2, 1], [0, 1, 0]], "{from} {marked}");
}

/// Its text is open from then on. The rows beside it were read by one person, and the text doesn't say them.
#[test]
fn a_page_of_one_person_that_moves_open_shows_others_only_what_its_file_says() {
    for from in ["ours", "hers"] {
        let dir = folder(&format!("move-open-{from}"));
        let (_, why, ok) = run("copy", &dir.0, &known_company(brain_with(from)));
        assert!(ok, "{why}");
        let b = Brain::open(&dir.0).unwrap();
        moves(&b, from, "s", true);
        assert_eq!(rows_seen(&b), [[1, 2, 1], [0, 1, 0]], "{from}");
        assert_eq!(bobs(&b, "s")["page"], true);
    }
}

fn git(repo: &Path, args: &[&str]) -> String {
    let who = ["-c", "user.name=Bob", "-c", "user.email=bob@example.com"];
    let mut c = Command::new("git");
    let out = c.current_dir(repo).args(who).args(args).output().unwrap();
    let why = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{why}");
    String::from_utf8(out.stdout).unwrap()
}
/// Somebody makes a page of that name by hand.
fn by_hand(repo: &Path) {
    std::fs::create_dir_all(repo.join("people")).unwrap();
    std::fs::write(repo.join(format!("{MOVED}.md")), "Somebody else.\n").unwrap();
    git(repo, &["add", "people"]);
    git(repo, &["commit", "-qm", "another", "--", "people"]);
}

/// In this folder and those in it.
fn may_write(dir: &Path, may: bool) {
    let mode = if may { "u+w" } else { "a-w" };
    let done = Command::new("chmod").args(["-R", mode]).arg(dir).status();
    assert!(done.unwrap().success());
}

/// Bob could read it before, so he reads as much of it afterwards.
#[test]
fn a_page_of_a_copy_that_git_did_not_take_is_back_with_all_that_came_with_it() {
    for to in ["t", "hers"] {
        let dir = folder(&format!("move-held-{to}"));
        let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
        assert!(ok, "{why}");
        let b = Brain::open(&dir.0).unwrap();
        let (before, his) = (all_of_it(&b, "s"), bobs(&b, "s"));
        // Git can't write there until somebody has made a page of that name.
        let repo = dir.0.join("files").join(to);
        let objects = repo.join(".git/objects");
        may_write(&objects, false);
        moves(&b, "s", to, false);
        may_write(&objects, true);
        by_hand(&repo);
        let Records::Followed(brain) = &b.records else {
            panic!("no files")
        };
        for _ in 0..3 {
            for source in [to, "s"] {
                brain.round(source).unwrap();
            }
        }
        assert!(!brain.held(to).is_empty());
        let now = all_of_it(&b, "s");
        for part in ["page", "kept", "links", "entries", "takes", "facts"] {
            assert_eq!(now[part], before[part], "{to}: {part}");
        }
        assert_eq!(
            now["versions"].as_array().unwrap()[..2],
            before["versions"].as_array().unwrap()[..],
            "{to}"
        );
        assert_eq!(bobs(&b, "s"), his, "{to}");
        assert_eq!(
            bobs(&b, to),
            json!({ "page": to == "t", "versions": [], "facts": [] })
        );
    }
}

/// The other database had the days beside the link. The file has them, too, so nobody takes what has ended for what is.
#[test]
fn a_link_that_ended_has_ended_for_everybody_when_its_page_moves_open() {
    let line = format!(
        "\n\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n| {COMPANY} | advises | manual | 2020-02-01 | 2025-06-30 | as a friend |\n<!--- gbrain:links:end -->\n"
    );
    let turn = |kind: &str, what: &str, on: &str, origin: Value| {
        let source = if origin.is_null() {
            Value::Null
        } else {
            "manual".into()
        };
        json!({ "to_page_id": 8, "link_type": kind, "kind": what, "occurred_on": on, "producer": "manual", "created_at": "2026-01-01", "origin_page_id": origin, "link_source": source }).to_string()
    };
    for (from, open) in [("ours", true), ("hers", true), ("ours", false)] {
        let mut all = brain_with(from);
        let one = &mut all.iter_mut().find(|l| l["page"]["id"] == 3).unwrap()["page"];
        for text in ["/file", "/body/truth"] {
            let text = one.pointer_mut(text).unwrap();
            let end = format!("[[{COMPANY}]].");
            *text = text
                .as_str()
                .unwrap()
                .replacen(&end, &format!("{end}{line}"), 1)
                .into();
        }
        one["links"].as_array_mut().unwrap().push(json!([7, { "to": 8, "kind": "advises", "source": "manual", "origin": 3, "kept": { "postgres": "{\"id\": 7}" } }]));
        one["page"]["kept"] = json!({ "postgres": "{}", "rows": { "link_transitions": [
            turn("advises", "start", "2017-01-01", 3.into()), turn("advises", "end", "2018-12-31", 3.into()), turn("advises", "start", "2020-02-01", 3.into()), turn("advises", "end", "2025-06-30", 3.into()), turn("founded", "end", "2024-12-31", Value::Null)] } });
        let dir = folder(&format!("move-ended-{from}-{open}"));
        let (_, why, ok) = run("copy", &dir.0, &all);
        assert!(ok, "{why}");
        let b = Brain::open(&dir.0).unwrap();
        let stand = |who: fn() -> Caller| {
            let ask = links::Backlinks {
                slug: COMPANY.into(),
                all: true,
                limit: 9,
                ..links::Backlinks::default()
            };
            let told = b.links(who, &links::Ask::Backlinks(ask)).unwrap().1;
            let one = |r: &Value| {
                let stints = r["stints"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|s| format!(" {} {}", s["from"], s["until"]))
                    .collect::<String>();
                format!("{} {}{stints}", r["link_type"], r["status"]).replace('"', "")
            };
            told.rows
                .iter()
                .map(one)
                .filter(|r| !r.starts_with("mentions"))
                .collect::<Vec<_>>()
        };
        fn bob() -> Caller {
            Caller {
                member: Some("bob".into()),
                ..Caller::default()
            }
        }
        let ended = "advises ended 2020-02-01 2025-06-30";
        let hers = [
            "advises ended 2017-01-01 2018-12-31 2020-02-01 2025-06-30",
            "founded event 2024-12-31 null",
        ];
        assert_eq!(
            (stand(Caller::local), stand(bob)),
            (hers.map(String::from).to_vec(), vec![]),
            "{from}"
        );
        let company = |more: Value| goes(&b, from, "s", true, &more);
        let was = company(json!({ "slug": COMPANY, "preview": true }))["answer"]["was"]["revision"]
            .take();
        assert_eq!(
            company(json!({ "slug": COMPANY, "expected_revision": was, "request_id": "company" }))
                ["answer"]["status"],
            "moved"
        );
        moves(&b, from, "s", open);
        let others: &[&str] = if open { &[ended] } else { &[] };
        assert_eq!(
            (stand(Caller::local), stand(bob)),
            (
                hers.map(String::from).to_vec(),
                others.iter().map(|s| s.to_string()).collect()
            ),
            "{from} {open}"
        );
    }
}

/// So nobody can make another page of that name, there or where it was, before Git has it.
#[test]
fn a_page_of_a_copy_is_in_git_as_soon_as_it_has_moved_or_stays_where_it_is() {
    let dir = folder("move-now");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let before = all_of_it(&b, "s");
    let repo = |source: &str| dir.0.join("files").join(source);
    let seen = goes(&b, "s", "t", false, &json!({ "preview": true }));
    by_hand(&repo("t"));
    let was = &seen["answer"]["was"]["revision"];
    let ask = json!({ "expected_revision": was, "request_id": "move" });
    let said = goes(&b, "s", "t", false, &ask);
    assert!(said["refused"].is_object(), "{said}");
    assert_eq!(all_of_it(&b, "s"), before);
    moves(&b, "s", "hers", false);
    let there = git(&repo("hers"), &["show", &format!("HEAD:{MOVED}.md")]);
    assert!(there.contains("Zoe works at"), "{there}");
}

/// Only the other database knew that, and it's the page's file that says it again.
#[test]
fn what_was_withdrawn_before_the_copy_stays_withdrawn_where_its_page_goes() {
    let mut all = brain_with("s");
    all.retain(|l| l["fact"]["id"] != 12 && l["fact"]["id"] != 14);
    let print = "f4cf5e19ea73006c9c01cceb43e4036452308d8a7813a2f8343d295ced3fc840";
    let end = all.len() - 1;
    all.insert(
        end,
        json!({ "withdrawn": { "source": "s", "subject": MOVED, "fingerprint": print } }),
    );
    let dir = folder("move-withdrawn");
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let before = bobs(&b, "s");
    assert_eq!(before["facts"], json!(["She lives in Bergen"]));
    moves(&b, "s", "t", false);
    assert_eq!(bobs(&b, "t"), before);
    moves(&b, "t", "s", false);
    assert_eq!(bobs(&b, "s"), before);
}

/// The move would wait then, and others could make a page of that name before Git has it.
#[test]
fn a_page_of_a_copy_stays_where_it_is_while_git_would_not_take_it() {
    let dir = folder("move-waits");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let before = all_of_it(&b, "s");
    let repo = dir.0.join("files/t");
    let file = repo.join(format!("{MOVED}.md"));
    let merge = repo.join(".git/MERGE_HEAD");
    let lock = repo.join(".git/index.lock");
    let refused = |id: &str| {
        let seen = goes(&b, "s", "t", false, &json!({ "preview": true }));
        let was = &seen["answer"]["was"]["revision"];
        let ask = json!({ "expected_revision": was, "request_id": id });
        let said = goes(&b, "s", "t", false, &ask);
        assert_eq!(said["refused"]["code"], "writer_busy", "{id}: {said}");
        assert_eq!(all_of_it(&b, "s"), before, "{id}");
    };
    std::fs::create_dir_all(repo.join("people")).unwrap();
    std::fs::write(&file, "Somebody else.\n").unwrap();
    refused("not-committed");
    assert_eq!(std::fs::read(&file).unwrap(), b"Somebody else.\n");
    std::fs::remove_file(&file).unwrap();
    std::fs::write(&merge, git(&repo, &["rev-parse", "HEAD"])).unwrap();
    refused("merge");
    std::fs::remove_file(&merge).unwrap();
    git(&repo, &["checkout", "-qb", "other"]);
    refused("branch");
    git(&repo, &["checkout", "-q", "-"]);
    std::fs::write(&lock, "").unwrap();
    refused("locked");
    std::fs::remove_file(&lock).unwrap();
    moves(&b, "s", "t", false);
    // Whoever asks again hears what was done, whatever Git is at by now.
    std::fs::write(&merge, git(&repo, &["rev-parse", "HEAD"])).unwrap();
    let ask = json!({ "expected_revision": "gone", "request_id": "s-t-false" });
    let again = goes(&b, "s", "t", false, &ask);
    assert!(again["refused"]["code"] != "writer_busy", "{again}");
}

/// A round locks files too, among them those of a save that waits while its folder is kept out of Git by now. Here they're so many that the page's are among them.
#[test]
fn a_page_of_a_copy_moves_while_a_save_of_very_many_files_waits_there() {
    let dir = folder("move-many");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let Records::Followed(files) = &b.records else { panic!("no files") };
    let repo = dir.0.join("files/t");
    let commit = || {
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "by hand"]);
    };
    std::fs::create_dir_all(repo.join("raw")).unwrap();
    for n in 0..400 {
        let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|";
        let rows = format!("<!--- gbrain:facts:begin -->\n{head}\n| 1 | Likes kettles | fact | 1.0 | world | high | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->");
        std::fs::write(repo.join(format!("raw/call-{n}.md")), format!("# Call {n}\n\n## Facts\n\n{rows}\n")).unwrap();
    }
    commit();
    files.round("t").unwrap();
    let ask = |name: &str, ask: Value| b.command(Caller::local(), serde_json::from_value(json!({})).unwrap(), name, &ask).unwrap();
    let said = ask("remember", json!({ "fact": "Likes kettles", "provenance": "chat", "share": true, "source_id": "t", "request_id": "r1" }));
    files.round("t").unwrap();
    // Nothing goes to Git before it's clear which folder is meant.
    let name = |text: &str| {
        std::fs::write(repo.join("gbrain.yml"), text).unwrap();
        commit();
    };
    name("storage:\n  db_only: 5\n");
    let seen = goes(&b, "s", "t", false, &json!({ "preview": true }));
    let said = ask("forget", json!({ "fact_id": said["answer"]["id"], "request_id": "f1" }));
    assert_eq!(said["refused"], Value::Null, "{said}");
    assert!(!files.round("t").unwrap());
    name("storage:\n  db_only:\n    - raw/\n");
    let (done, is_done) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let went = goes(&b, "s", "t", false, &json!({ "expected_revision": seen["answer"]["was"]["revision"], "request_id": "move" }));
        done.send(went["answer"]["status"].clone()).unwrap();
    });
    assert_eq!(is_done.recv_timeout(std::time::Duration::from_secs(60)), Ok(json!("moved")));
}

/// The fact is on a page that is kept out of Git, and that page is as it was before the save while the other half waits.
#[test]
fn both_halves_of_a_save_that_was_set_aside_go_back() {
    let dir = folder("back-halves");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let Records::Followed(files) = &b.records else { panic!("no files") };
    let repo = dir.0.join("files/t");
    let by_hand = |path: &str, text: &str| {
        std::fs::create_dir_all(repo.join(path).parent().unwrap()).unwrap();
        std::fs::write(repo.join(path), text).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "by hand"]);
    };
    by_hand("gbrain.yml", "storage:\n  db_only:\n    - raw/\n");
    by_hand("people/erin-example.md", "# Erin\n");
    files.round("t").unwrap();
    let remember = |fact: &str, entity: &str, more: Value| {
        let mut ask = json!({ "fact": fact, "entity": entity, "provenance": "chat", "share": true, "source_id": "t", "request_id": fact });
        ask.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let said = b.command(Caller::local(), serde_json::from_value(json!({})).unwrap(), "remember", &ask).unwrap();
        assert_eq!(said["refused"], Value::Null, "{said}");
        said["answer"]["id"].clone()
    };
    b.command(Caller::local(), serde_json::from_value(json!({})).unwrap(), "put_page", &json!({ "slug": "raw/erin", "content": "# Call\n", "source_id": "t", "request_id": "call" })).unwrap();
    let blue = remember("Her door is blue", "people/erin-example", json!({}));
    files.round("t").unwrap();
    remember("Her door is green", "raw/erin", json!({ "replaces": blue }));
    let text = std::fs::read_to_string(repo.join("people/erin-example.md")).unwrap();
    assert!(text.contains("door is blue"), "{text}");
    by_hand("people/erin-example.md", &text.replace("| chat |", "| a letter |"));
    drop(b);
    let (said, why, ok) = run("back", &dir.0, &[json!({ "held": {} })]);
    assert!(ok, "{why}");
    let held: Vec<_> = said[1]["held"].as_array().unwrap().iter().map(|h| (h["path"].as_str().unwrap(), h["text"].to_string().contains("door is green"))).collect();
    assert_eq!(held, [("people/erin-example.md", false), ("raw/erin.md", true)]);
}

/// A page that is marked private waits beside the other source's repository for as long as others read that one.
#[test]
fn a_page_of_a_copy_that_has_moved_is_not_back_where_it_was_much_later() {
    let dir = folder("move-later");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("ours"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    moves(&b, "ours", "t", false);
    let Records::Followed(brain) = &b.records else {
        panic!("no files")
    };
    brain.round("ours").unwrap();
    by_hand(&dir.0.join("files/t"));
    brain.round("t").unwrap();
    let alone = Source {
        id: "t".into(),
        private_to: "alice".into(),
        ..Source::default()
    };
    b.save(&Change::PutSource(alone), &[].into()).unwrap();
    brain.round("t").unwrap();
    assert!(!brain.held("t").is_empty());
    let now = b.records.store().snapshot().unwrap();
    let at = |source: &str| now.unchecked().page_at(source, MOVED).unwrap();
    assert_eq!((at("ours"), at("t")), (None, Some(3)));
}

/// The file has that link and that entry, and the other database knew more of them.
#[test]
fn what_a_row_says_more_than_its_file_is_not_for_others_when_a_page_moves_open() {
    // Its file doesn't say that it's over.
    for past in [false, true] {
        let mut all = brain_with("ours");
        let its = |l: &&mut Value| l["page"]["id"] == 3;
        let one = &mut all.iter_mut().find(its).unwrap()["page"];
        one["links"].as_array_mut().unwrap().push(json!([7, { "to": 8, "kind": "backs", "source": "mentions", "kept": { "postgres": "{\"id\": 7}" } }]));
        one["links"][0][1]["context"] = "Zoe works at".into();
        one["links"][0][1]["past"] = past.into();
        one["entries"][0][1]["detail"] = "She was angry.".into();
        let turn = json!({ "to_page_id": 8, "link_type": "backs", "kind": "start", "occurred_on": "2025-02-02" });
        one["page"]["kept"] = json!({ "postgres": "{\"id\": 3}", "rows": { "link_transitions": [turn.to_string()] } });
        let dir = folder(&format!("move-says-more-{past}"));
        let (_, why, ok) = run("copy", &dir.0, &all);
        assert!(ok, "{why}");
        let b = Brain::open(&dir.0).unwrap();
        let company = json!({ "slug": COMPANY, "preview": true });
        let seen = goes(&b, "ours", "s", true, &company);
        let was = &seen["answer"]["was"]["revision"];
        let company = json!({ "slug": COMPANY, "expected_revision": was, "request_id": "company" });
        let done = goes(&b, "ours", "s", true, &company);
        assert_eq!(done["answer"]["status"], "moved", "{done}");
        let before = b.records.store().snapshot().unwrap();
        moves(&b, "ours", "s", true);
        let bob = Caller {
            member: Some("bob".into()),
            ..Caller::default()
        };
        let after = b.records.store().snapshot().unwrap();
        // Also whoever began to read before the move.
        let links = [if past { "" } else { "mentions" }, "mentions founded backs"];
        for (when, now, links) in [("before", &before, ["", ""]), ("after", &after, links)] {
            let seen = |c: &Caller| {
                let all = now.read_links(c, 3, Way::From, &[], 99).unwrap().items;
                let kinds: Vec<String> = all.into_iter().map(|l| l.1.kind).collect();
                let others = [
                    now.read_entries(c, 3).unwrap().len(),
                    now.read_takes(c, 3).unwrap().len(),
                    now.read_turns(c, 3).unwrap().len(),
                ];
                (kinds.join(" "), others)
            };
            assert_eq!(seen(&bob), (links[0].into(), [0, 0, 0]), "{when}");
            let texts = now.read_chunks(&bob, 3).unwrap();
            assert_eq!(texts.is_empty(), when == "before", "{texts:?}");
            assert_eq!(
                seen(&Caller::local()),
                (links[1].into(), [2, 1, 1]),
                "{when}"
            );
            let old = now.read_versions(&bob, 3).unwrap();
            assert!(
                old.iter().all(|v| !v.1.truth.contains("once")),
                "{when} {old:?}"
            );
        }
    }
}

/// The save that takes the older page away would take the one that has come with it.
#[test]
fn a_page_of_a_copy_waits_until_an_older_one_of_its_name_has_gone_from_git() {
    let dir = folder("move-same");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let Records::Followed(brain) = &b.records else {
        panic!("no files")
    };
    let repo = |source: &str| dir.0.join("files").join(source);
    let its = std::fs::read(repo("s").join(format!("{MOVED}.md"))).unwrap();
    std::fs::create_dir_all(repo("t").join("people")).unwrap();
    std::fs::write(repo("t").join(format!("{MOVED}.md")), its).unwrap();
    git(&repo("t"), &["add", "people"]);
    git(&repo("t"), &["commit", "-qm", "the same", "--", "people"]);
    brain.round("t").unwrap();
    let objects = repo("ours").join(".git/objects");
    may_write(&objects, false);
    moves(&b, "t", "ours", false);
    let before = all_of_it(&b, "s");
    let seen = goes(&b, "s", "t", false, &json!({ "preview": true }));
    let was = &seen["answer"]["was"]["revision"];
    let ask = json!({ "expected_revision": was, "request_id": "too-soon" });
    let said = goes(&b, "s", "t", false, &ask);
    assert_eq!(said["refused"]["code"], "writer_busy", "{said}");
    assert_eq!(all_of_it(&b, "s"), before);
    may_write(&objects, true);
    for source in ["ours", "t"] {
        let _ = brain.round(source);
    }
    moves(&b, "s", "t", false);
    for source in ["ours", "s", "t"] {
        brain.round(source).unwrap();
    }
    assert_eq!(all_of_it(&b, "t")["page"], 3);
}

/// Facts of the other database that are in no file. Somebody can say the same as a private one, and each can be forgotten.
#[test]
fn facts_beside_the_files_of_a_copy_are_kept_apart_and_can_be_forgotten() {
    let dir = folder("beside-forgotten");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let who = |id: &str| Caller {
        member: Some(id.into()),
        ..Caller::default()
    };
    let ask = |b: &Brain, member: &str, name: &str, p: Value| {
        let key = serde_json::from_value(json!({ "source": "s" })).unwrap();
        let a = b.command(who(member), key, name, &p).unwrap();
        a["answer"].clone()
    };
    let known = |b: &Brain, member: &str| {
        let now = b.records.store().snapshot().unwrap();
        let p = now.unchecked().page_at("s", MOVED).unwrap().unwrap();
        let all = now.read_facts(&who(member), p, 99).unwrap().items;
        let all = all.into_iter().filter(|f| f.1.expired_at.is_empty());
        let mut all: Vec<_> = all.map(|f| (f.1.text, f.1.visibility)).collect();
        all.sort();
        all
    };
    let is = |all: &[(&str, &str)]| -> Vec<(String, String)> {
        all.iter().map(|f| (f.0.into(), f.1.into())).collect()
    };
    let tuba = ("She plays the tuba", "world");
    let bergen = ("She lives in Bergen", "world");
    let leave = |readers| ("She wants to leave", readers);
    let id = |b: &Brain, n: u64| {
        let f = (b.records.store().snapshot().unwrap().unchecked()).get::<Fact>(n, 0);
        fact_id(b.records.store(), n, &f.unwrap().unwrap())
    };
    let b = Brain::open(&dir.0).unwrap();
    let said = json!({ "fact": leave("").0, "entity": MOVED, "provenance": "chat", "share": true, "request_id": "r1" });
    let a = ask(&b, "bob", "remember", said);
    assert!(a["id"].is_string(), "{a}");
    assert_eq!(known(&b, "bob"), is(&[bergen, tuba, leave("world")]));
    let all = [bergen, tuba, leave("private"), leave("world")];
    assert_eq!(known(&b, "alice"), is(&all));
    for (n, left) in [(15, &all[1..]), (13, &[tuba, leave("world")][..])] {
        let p = json!({ "id": id(&b, n), "request_id": format!("forget {n}") });
        let a = ask(&b, "alice", "forget", p);
        assert_eq!(a["expired"], true, "{a}");
        assert_eq!(known(&b, "alice"), is(left));
    }
    drop(b);
    let b = Brain::open(&dir.0).unwrap();
    assert_eq!(known(&b, "bob"), is(&[tuba, leave("world")]));
    // Git doesn't say that anybody had it as a private one.
    drop(b);
    let there = git(&dir.0.join("files/s"), &["log", "-p", "--all"]);
    assert!(
        there.contains(leave("").0) && there.contains("withdrawn_on"),
        "{there}"
    );
    assert!(!there.contains("visibility: private\n+subject"), "{there}");
}

/// A copy with facts that no file has: on no page, on one that isn't there, and on one that no file can be called like.
fn brain_with_loose_facts() -> Vec<Value> {
    let mut all = brain_with("s");
    let end = all.pop().unwrap();
    let mut event = page(7, EVENT, false, "Lunch with Zoe.");
    event["page"].as_object_mut().unwrap().remove("file");
    let at = all.iter().position(|l| l["page"]["id"] == 8).unwrap();
    all.insert(at, event);
    let loose = |id: u64, text: &str, visibility: &str, more: Value| {
        let mut f = json!({ "source": "s", "text": text, "kind": "fact", "visibility": visibility, "confidence": 1.0, "created_at": "2024-02-02",
            "kept": { "postgres": format!("{{\"id\": {id}}}") } });
        f.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        json!({ "fact": { "id": id, "open": visibility == "world", "fact": f } })
    };
    for (id, text, visibility, more) in LOOSE {
        all.push(loose(id, text, visibility, serde_json::from_str(more).unwrap()));
    }
    all.push(end);
    all
}
const EVENT: &str = "calendar:event-1";
const LOOSE: [(u64, &str, &str, &str); 7] = [
    (16, "The office moves in May", "world", "{}"),
    (17, "Charlie likes tea", "world", r#"{"subject": "charlie-example"}"#),
    (18, "Zoe skis", "world", r#"{"subject": "people/zoe-example", "about": 3}"#),
    (19, "The deal is off", "private", "{}"),
    (20, "Shoes come off at the door", "world", r#"{"on": "notes/gone", "subject": "notes/gone", "in_file": true}"#),
    (21, "Lunch is at noon", "world", r#"{"page": 7, "about": 7, "on": "calendar:event-1", "subject": "calendar:event-1"}"#),
    (22, "The office moves in May", "world", r#"{"subject": "companies/widget-co", "about": 8}"#),
];
fn said_by(b: &Brain, member: &str, name: &str, p: Value) -> Value {
    let who = Caller { member: Some(member.into()), ..Caller::default() };
    let key = serde_json::from_value(json!({ "source": "s" })).unwrap();
    b.command(who, key, name, &p).unwrap()
}
fn id_now(b: &Brain, n: u64) -> String {
    let f = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0);
    fact_id(b.records.store(), n, &f.unwrap().unwrap())
}

#[test]
fn a_fact_that_no_file_has_can_be_forgotten_and_stays_so() {
    let dir = folder("loose-forgotten");
    let (_, why, ok) = run("copy", &dir.0, &brain_with_loose_facts());
    assert!(ok, "{why}");
    let left = |b: &Brain| -> Vec<u64> {
        let now = b.records.store().snapshot().unwrap();
        let is_there = |n: &u64| now.unchecked().get::<Fact>(*n, 0).unwrap().is_some();
        LOOSE.iter().map(|f| f.0).filter(is_there).collect()
    };
    let b = Brain::open(&dir.0).unwrap();
    let ids: Vec<String> = LOOSE.iter().map(|f| id_now(&b, f.0)).collect();
    // Bob can't tell the private one from one that was never there.
    let ask = |n: usize| json!({ "id": ids[n], "request_id": format!("forget {n}") });
    let a = said_by(&b, "bob", "forget", ask(3));
    assert_eq!(a["refused"]["code"], "not_found", "{a}");
    let mut there: Vec<u64> = LOOSE.iter().map(|f| f.0).collect();
    for n in [6, 1, 2, 3, 4, 5, 0] {
        let a = said_by(&b, if n == 3 { "alice" } else { "bob" }, "forget", ask(n));
        assert_eq!(a["answer"]["expired"], true, "{n}: {a}");
        there.retain(|id| *id != LOOSE[n].0);
        assert_eq!(left(&b), there);
        let again = said_by(&b, "alice", "forget", json!({ "id": ids[n], "request_id": format!("again {n}") }));
        assert_eq!(again["refused"]["code"], "not_found", "{again}");
    }
    let named = |n: u64| changed_since(&b, 5, 22)[&n].clone();
    assert!(LOOSE.iter().all(|f| named(f.0) == json!({ "number": f.0, "gone": true })));
    drop(b);
    let b = Brain::open(&dir.0).unwrap();
    assert!(left(&b).is_empty());
    let a = said_by(&b, "bob", "remember", json!({ "fact": "Charlie likes tea", "entity": "charlie-example", "provenance": "chat", "share": true, "request_id": "r" }));
    assert!(a["refused"]["message"].as_str().unwrap().contains("fact_withdrawn"), "{a}");
    drop(b);
    // Git says of the open ones that they were withdrawn, and nothing of the private one.
    let there = git(&dir.0.join("files/s"), &["log", "-p", "--all"]);
    assert_eq!(there.matches("+visibility: world\n+subject").count(), 6, "{there}");
    assert!(!there.contains("+visibility: private\n+subject"), "{there}");
}

#[test]
fn a_fact_that_no_file_has_can_be_replaced_and_what_took_its_place_is_named() {
    let dir = folder("loose-replaced");
    let (_, why, ok) = run("copy", &dir.0, &brain_with_loose_facts());
    assert!(ok, "{why}");
    let mut b = Brain::open(&dir.0).unwrap();
    // The last two are beside the file of an open page.
    for (n, member) in [(16, "bob"), (17, "bob"), (18, "bob"), (19, "alice"), (20, "bob"), (21, "bob"), (22, "bob"), (15, "bob"), (13, "alice")] {
        let row = |b: &Brain, n: u64| b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0).unwrap().unwrap();
        let old = row(&b, n);
        let id = id_now(&b, n);
        let at = said_by(&b, member, "fact", json!({ "fact_id": id }));
        let at = at["answer"].clone();
        assert_eq!((&at["source_id"], &at["is_current"], at["is_private"] == true), (&"s".into(), &true.into(), old.is_private()), "{n}: {at}");
        // As `correct` asks, with other words and then with the same.
        let mut p = json!({ "fact": format!("Not so: {}", old.text), "provenance": "chat", "replaces": id, "source_id": "s", "request_id": format!("r{n}") });
        if at["about"] != "" {
            p["entity"] = at["about"].clone();
        }
        if old.is_private() {
            p["visibility"] = "private".into();
        }
        if old.is_private() {
            // Bob isn't told that there is one.
            let mut his = p.clone();
            (his["visibility"], his["share"]) = (Value::Null, true.into());
            let a = said_by(&b, "bob", "remember", his);
            assert_eq!(a["refused"]["code"], "not_found", "{a}");
        }
        let a = said_by(&b, member, "remember", p.clone());
        assert_eq!(a["answer"]["status"], "superseded", "{n}: {a}");
        // The same call gives the same answer, and another one finds nothing to replace.
        assert_eq!(said_by(&b, member, "remember", p.clone())["answer"]["id"], a["answer"]["id"]);
        p["request_id"] = format!("late {n}").into();
        assert_eq!(said_by(&b, member, "remember", p)["refused"]["code"], "not_found");
        for _ in 0..2 {
            let now = row(&b, n);
            assert!(!now.expired_at.is_empty() && now.superseded_by != 0, "{now:?}");
            assert_eq!((&now.text, &now.visibility), (&old.text, &old.visibility));
            assert_eq!(id_now(&b, now.superseded_by), a["answer"]["id"].as_str().unwrap());
            let new = row(&b, now.superseded_by);
            assert_eq!((&new.text, new.is_private()), (&format!("Not so: {}", old.text), old.is_private()));
            assert_eq!(changed_since(&b, 100, 22)[&n]["fact"]["expired_at"], now.expired_at.as_str());
            drop(b);
            b = Brain::open(&dir.0).unwrap();
        }
    }
    // What was only replaced can be said again.
    let a = said_by(&b, "bob", "remember", json!({ "fact": "The office moves in May", "provenance": "chat", "share": true, "request_id": "again" }));
    assert_eq!(a["answer"]["status"], "inserted", "{a}");
}

/// Somebody gives a fact the subject it lacks: the same words, and the older one ends.
#[test]
fn a_fact_that_no_file_has_can_be_attached_to_somebody_with_the_same_words() {
    let dir = folder("loose-attached");
    let (_, why, ok) = run("copy", &dir.0, &brain_with_loose_facts());
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let a = said_by(&b, "bob", "remember", json!({ "fact": "The office moves in May", "entity": "notes/other", "provenance": "chat", "share": true, "replaces": id_now(&b, 16), "request_id": "r" }));
    assert_eq!(a["answer"]["status"], "superseded", "{a}");
    let now = b.records.store().snapshot().unwrap();
    let row = |n: u64| now.unchecked().get::<Fact>(n, 0).unwrap().unwrap();
    assert_eq!(row(row(16).superseded_by).subject, "notes/other");
    // The one with these words about somebody else stays.
    assert!(row(22).expired_at.is_empty());
}

/// Some pages came without a file: no file can be called like them. What is said of them goes to nobody else, and a private one is named nowhere in Git.
#[test]
fn a_fact_about_a_page_that_no_file_has_goes_to_no_other_page() {
    let dir = folder("loose-pages");
    let mut all = brain_with_loose_facts();
    let at = all.iter().position(|l| l["page"]["id"] == 7).unwrap();
    let mut pages = vec![page(4, "people/müller", false, "Lunch is late."), page(5, "people/muller", false, "Somebody else."), page(6, "calendar:secret", true, "Hidden.")];
    for n in [0, 2] {
        pages[n]["page"].as_object_mut().unwrap().remove("file");
    }
    all.splice(at..at, pages);
    let end = all.pop().unwrap();
    for (id, on, text, open) in [(23, 4, "Lunch is late", true), (24, 6, "The party is on Friday", false), (25, 6, "Bring a cake", false)] {
        let slug = if on == 4 { "people/müller" } else { "calendar:secret" };
        all.push(json!({ "fact": { "id": id, "open": open, "fact": { "source": "s", "page": on, "about": on, "subject": slug, "on": slug, "text": text, "kind": "fact",
            "visibility": "world", "confidence": 1.0, "kept": { "postgres": format!("{{\"id\": {id}}}") } } } }));
    }
    all.push(end);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let row = |n: u64| b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0).unwrap();
    for (n, member) in [(23, "bob"), (24, "alice"), (25, "alice")] {
        let id = id_now(&b, n);
        let at = said_by(&b, member, "fact", json!({ "fact_id": id }))["answer"].clone();
        let p = json!({ "fact": format!("Not so {n}"), "entity": at["about"], "replaces": id, "provenance": "chat", "source_id": "s", "request_id": format!("r{n}") });
        assert_eq!(said_by(&b, "bob", "forget", json!({ "id": id_now(&b, 24), "request_id": "his" }))["refused"]["code"], "not_found");
        let a = said_by(&b, member, "remember", p);
        assert_eq!(a["answer"]["status"], "superseded", "{a}");
        assert_eq!(a["answer"]["notices"][0]["code"], "entity_not_attached", "{a}");
        assert_eq!(a["answer"]["visibility"], if n == 23 { "world" } else { "private" }, "{a}");
        let new = row(row(n).unwrap().superseded_by).unwrap();
        assert_eq!((new.about, &*new.subject), (0, ""), "{new:?}");
        assert_eq!(new.text, format!("Not so {n}"));
    }
    // Its page goes on saying so, and he is told.
    let p = json!({ "id": id_now(&b, 23), "request_id": "f" });
    let a = said_by(&b, "bob", "forget", p);
    assert_eq!(a["answer"]["notices"][0]["code"], "page_still_says_it", "{a}");
    assert!(row(23).is_none());
    drop(b);
    let there = git(&dir.0.join("files/s"), &["log", "-p", "--all"]);
    assert!(there.contains("Not so 23") && !there.contains("Not so 24") && !there.contains("Not so 25"), "{there}");
    assert!(!there.contains("calendar:secret") && !there.contains("party"), "{there}");
}

/// The page's own file says it from then on: it's still the same fact, and isn't ended by itself. Two rows of the same are ended together, and the
/// page still takes what Git says.
#[test]
fn a_fact_beside_a_file_can_be_put_into_it_with_the_same_words() {
    let dir = folder("loose-same");
    let mut all = brain_with("s");
    let end = all.pop().unwrap();
    let mut twin = all.last().unwrap().clone();
    twin["fact"]["id"] = 16.into();
    all.extend([twin, end]);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let p = |id: String, text: &str| json!({ "fact": text, "entity": MOVED, "provenance": "chat", "share": true, "replaces": id, "request_id": text });
    let a = said_by(&b, "bob", "remember", p(id_now(&b, 15), "She lives in Bergen"));
    assert_eq!(a["answer"]["status"], "superseded", "{a}");
    let believed = |b: &Brain| {
        let now = b.records.store().snapshot().unwrap();
        let r = now.unchecked();
        let id = r.page_at("s", MOVED).unwrap().unwrap();
        let all = r.facts_of(id).unwrap().into_iter().map(|n| r.get::<Fact>(n, 0).unwrap().unwrap());
        let mut all: Vec<_> = all.filter(|f| f.expired_at.is_empty()).map(|f| f.text).collect();
        all.sort();
        all
    };
    assert_eq!(believed(&b), ["She lives in Bergen", "She plays the tuba", "She wants to leave"]);
    let id = a["answer"]["id"].as_str().unwrap().to_owned();
    let a = said_by(&b, "bob", "remember", p(id, "She lives in Oslo now"));
    assert_eq!(a["answer"]["status"], "superseded", "{a}");
    assert_eq!(believed(&b), ["She lives in Oslo now", "She plays the tuba", "She wants to leave"]);
    // Somebody else's commit of the page still counts.
    let Records::Followed(files) = &b.records else { panic!() };
    files.round("s").unwrap();
    let repo = dir.0.join("files/s");
    let path = repo.join(format!("{MOVED}.md"));
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("| She lives in Oslo now |"), "{text}");
    std::fs::write(&path, text.replace("Zoe works at", "Zoe worked at")).unwrap();
    git(&repo, &["commit", "-qam", "by hand"]);
    files.round("s").unwrap();
    let now = b.records.store().snapshot().unwrap();
    let id = now.unchecked().page_at("s", MOVED).unwrap().unwrap();
    assert!(now.unchecked().get::<gbrain_records::rows::Body>(id, 0).unwrap().unwrap().truth.contains("Zoe worked at"));
    assert_eq!(believed(&b), ["She lives in Oslo now", "She plays the tuba", "She wants to leave"]);
}

/// One save can't end a private fact and say the new one to everybody, nor the other way round.
#[test]
fn a_private_fact_that_no_file_has_is_replaced_only_by_a_private_one() {
    let dir = folder("loose-private");
    let (_, why, ok) = run("copy", &dir.0, &brain_with_loose_facts());
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    // On no page, beside an open page, and an open one.
    for (n, more) in [(19, json!({})), (19, json!({ "entity": MOVED })), (13, json!({ "entity": MOVED, "share": true })), (16, json!({ "visibility": "private" }))] {
        let old = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0).unwrap().unwrap();
        let mut p = json!({ "fact": old.text, "provenance": "chat", "source_id": "s", "replaces": id_now(&b, n), "request_id": format!("r{n}{more}") });
        p.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let a = said_by(&b, "alice", "remember", p);
        assert!(a["refused"]["message"].as_str().unwrap().contains("only one is private"), "{n}: {a}");
        let now = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0).unwrap().unwrap();
        assert_eq!(now, old);
    }
    drop(b);
    let there = git(&dir.0.join("files/s"), &["log", "-p", "--all"]);
    assert!(!there.contains("The deal is off"), "{there}");
}

/// The words of the new fact were forgotten once, about somebody else. Without a page to attach it to, nobody can say who is meant, so it isn't saved,
/// and then the old one doesn't end either.
#[test]
fn a_fact_does_not_end_when_nothing_takes_its_place() {
    let dir = folder("loose-withdrawn");
    let mut all = brain_with_loose_facts();
    let at = all.iter().position(|l| l["page"]["id"] == 7).unwrap();
    let mut muller = page(4, "people/müller", false, "Lunch is late.");
    muller["page"].as_object_mut().unwrap().remove("file");
    all.insert(at, muller);
    let end = all.pop().unwrap();
    all.push(json!({ "fact": { "id": 23, "open": true, "fact": { "source": "s", "page": 4, "about": 4, "subject": "people/müller", "on": "people/müller", "text": "Lunch is late", "kind": "fact",
        "visibility": "world", "confidence": 1.0, "kept": { "postgres": "{\"id\": 23}" } } } }));
    all.push(end);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let a = said_by(&b, "bob", "forget", json!({ "id": id_now(&b, 18), "request_id": "f" }));
    assert_eq!(a["answer"]["expired"], true, "{a}");
    let p = json!({ "fact": "Zoe skis", "entity": "people/müller", "provenance": "chat", "share": true, "replaces": id_now(&b, 23), "request_id": "r" });
    let a = said_by(&b, "bob", "remember", p);
    assert!(a["refused"]["message"].as_str().unwrap().contains("fact_withdrawn"), "{a}");
    let old = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(23, 0).unwrap().unwrap();
    assert!(old.expired_at.is_empty() && old.superseded_by == 0, "{old:?}");
}

/// The page for facts without one says the same words about others. Those are facts of their own: they go on, and none of them is what took this one's place.
#[test]
fn a_fact_that_is_replaced_leaves_the_same_words_about_others_alone() {
    let dir = folder("loose-others");
    let mut all = brain_with_loose_facts();
    let end = all.pop().unwrap();
    // It was on that page in the old brain, and the file doesn't say it.
    let mut other = all.last().unwrap().clone();
    other["fact"]["id"] = 23.into();
    other["fact"]["fact"]["on"] = "memory/unattributed".into();
    all.extend([other, end]);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let words = "The office moves in May";
    let say = |entity: &str, replaces: Option<u64>, request: &str| {
        let mut p = json!({ "fact": words, "entity": entity, "provenance": "chat", "share": true, "request_id": request });
        if let Some(n) = replaces {
            p["replaces"] = id_now(&b, n).into();
        }
        let a = said_by(&b, "bob", "remember", p);
        a["answer"]["id"].as_str().unwrap_or_else(|| panic!("{a}")).to_owned()
    };
    let (first, second) = (say("fund-a", None, "1"), say("charlie-example", None, "2"));
    // This row says the same as the first one, so the first one is what took its place.
    assert_eq!(say("fund-a", Some(16), "3"), first);
    let row = |n: u64| b.records.store().snapshot().unwrap().unchecked().get::<Fact>(n, 0).unwrap().unwrap();
    assert_eq!(id_now(&b, row(16).superseded_by), first);
    let third = say("notes/other", Some(23), "4");
    assert_eq!(id_now(&b, row(23).superseded_by), third);
    let is_live = |id: &str| said_by(&b, "bob", "fact", json!({ "fact_id": id }))["answer"]["is_current"] == true;
    assert!(is_live(&first) && is_live(&second) && is_live(&third) && row(22).expired_at.is_empty());
}

/// Somebody wrote the row by hand, and calls the fund another way. It's still the same one, so the new row says the same as his.
#[test]
fn a_fact_can_be_replaced_by_one_that_a_row_written_by_hand_says_already() {
    let dir = folder("loose-by-hand");
    let (_, why, ok) = run("copy", &dir.0, &brain_with_loose_facts());
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let p = |replaces: Option<String>, request: &str| {
        let mut p = json!({ "fact": "The office moves in May", "entity": "fund-a", "provenance": "chat", "share": true, "request_id": request });
        p.as_object_mut().unwrap().extend(replaces.map(|id| ("replaces".to_owned(), id.into())));
        said_by(&b, "bob", "remember", p)
    };
    let first = p(None, "1")["answer"]["id"].clone();
    let was = said_by(&b, "alice", "get_page", json!({ "slug": "memory/unattributed", "include_content": true }))["answer"].clone();
    let text = was["content"].as_str().unwrap().replace("| fund-a |", "| Fund-A |");
    assert!(text.contains("| Fund-A |"), "{text}");
    let a = said_by(&b, "alice", "put_page", json!({ "slug": "memory/unattributed", "content": text, "expected_revision": was["revision"], "request_id": "2" }));
    assert!(a["refused"].is_null(), "{a}");
    let a = p(Some(id_now(&b, 16)), "3");
    assert_eq!(a["answer"]["status"], "superseded", "{a}");
    let old = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(16, 0).unwrap().unwrap();
    assert_eq!(id_now(&b, old.superseded_by), first);
}

/// These words are forgotten for everybody, and the row on the private page calls itself open. Nothing would take the old one's place.
#[test]
fn a_fact_on_a_private_page_is_not_replaced_by_words_that_were_forgotten() {
    let dir = folder("loose-private-page");
    let mut all = brain_with_loose_facts();
    let at = all.iter().position(|l| l["page"]["id"] == 7).unwrap();
    all.insert(at, page(4, "notes/secret", true, "Hidden."));
    let end = all.pop().unwrap();
    all.push(json!({ "fact": { "id": 23, "open": false, "fact": { "source": "s", "page": 4, "about": 4, "subject": "notes/secret", "on": "notes/secret", "text": "The office is cold", "kind": "fact",
        "visibility": "private", "confidence": 1.0, "kept": { "postgres": "{\"id\": 23}" } } } }));
    all.push(end);
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let a = said_by(&b, "alice", "forget", json!({ "id": id_now(&b, 16), "request_id": "f" }));
    assert_eq!(a["answer"]["expired"], true, "{a}");
    let p = json!({ "fact": "The office moves in May", "entity": "notes/secret", "provenance": "chat", "source_id": "s", "replaces": id_now(&b, 23), "request_id": "r" });
    let a = said_by(&b, "alice", "remember", p);
    assert!(a["refused"]["message"].as_str().unwrap().contains("fact_withdrawn"), "{a}");
    let old = b.records.store().snapshot().unwrap().unchecked().get::<Fact>(23, 0).unwrap().unwrap();
    assert!(old.expired_at.is_empty() && old.superseded_by == 0, "{old:?}");
}

/// What `changed` says, asked for in answers of `most` each.
fn changed(b: &Brain, most: usize) -> std::collections::BTreeMap<u64, Value> {
    changed_since(b, most, 15)
}
fn changed_since(b: &Brain, most: usize, last: u64) -> std::collections::BTreeMap<u64, Value> {
    let (mut all, mut after) = (std::collections::BTreeMap::new(), 0);
    loop {
        let said = gbrain_query::back::changed(b, after, most).unwrap();
        assert_eq!(said["copied_to"], last, "{said}");
        for one in said["changed"].as_array().unwrap() {
            let number = one["number"].as_u64().unwrap();
            assert!(all.insert(number, one.clone()).is_none(), "{number} twice");
        }
        let Some(next) = said["next"].as_u64() else {
            return all;
        };
        assert!(next > after, "{said}");
        after = next;
    }
}

#[test]
fn a_copy_names_all_that_is_no_longer_as_it_was_copied() {
    let dir = folder("changed");
    let mut all = brain_with("s");
    for (id, slug) in [
        (2, "notes/hidden"),
        (4, "notes/deleted"),
        (5, "notes/purged"),
        (6, "notes/moved"),
    ] {
        let next = |l: &Value| l["page"]["id"].as_u64() > Some(id);
        let at = all.iter().position(next).unwrap();
        all.insert(at, page(id, slug, false, slug));
    }
    let (_, why, ok) = run("copy", &dir.0, &all);
    assert!(ok, "{why}");
    for _ in 0..2 {
        assert!(changed(&Brain::open(&dir.0).unwrap(), 5).is_empty());
    }

    let b = Brain::open(&dir.0).unwrap();
    let b = &b;
    let ask = |name: &str, more: Value| {
        let mut ask = json!({});
        if name != "forget" {
            ask["source_id"] = "s".into();
        }
        if name != "get_page" {
            ask["request_id"] = more.to_string().into();
        }
        ask.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        let key = serde_json::from_value(json!({})).unwrap();
        let said = b.command(Caller::local(), key, name, &ask).unwrap();
        assert!(!said["answer"].is_null(), "{name}: {said}");
        said["answer"].clone()
    };
    let has = |numbers: &[u64]| {
        let now = changed(b, 1);
        assert_eq!(now.keys().copied().collect::<Vec<_>>(), numbers, "{now:?}");
        assert_eq!(changed(b, 1000), now);
        now
    };
    let was = |slug: &str| ask("get_page", json!({ "slug": slug, "include_content": true }));

    let hidden = was("notes/hidden");
    let text = hidden["content"]
        .as_str()
        .unwrap()
        .replace("rating: 7", "rating: 7\nvisibility: private")
        + "\nMore.\n";
    ask(
        "put_page",
        json!({ "slug": "notes/hidden", "expected_revision": hidden["revision"], "content": text }),
    );
    let now = has(&[2]);
    assert_eq!(now[&2]["private"], true);
    assert_eq!(now[&2]["file"], was("notes/hidden")["content"]);
    assert_eq!(
        now[&2]["versions"][0][1]["truth"], "notes/hidden",
        "{now:?}"
    );

    let deleted = was("notes/deleted");
    ask(
        "delete_page",
        json!({ "slug": "notes/deleted", "expected_revision": deleted["revision"] }),
    );
    let now = has(&[2, 4]);
    assert!(!now[&4]["page"]["deleted_at"].is_null(), "{now:?}");
    assert_eq!(now[&4]["file"], deleted["content"]);

    ask(
        "delete_page",
        json!({ "slug": "notes/purged", "purge": true, "force": true }),
    );
    let now = has(&[2, 4, 5]);
    assert_eq!(now[&5], json!({ "number": 5, "gone": true }));

    ask(
        "put_page",
        json!({ "slug": "notes/new", "content": "New here.\n" }),
    );
    let now = has(&[2, 4, 5, 16]);
    assert!(now[&16]["file"].as_str().unwrap().contains("New here."));

    let revision = was("notes/moved")["revision"].clone();
    ask(
        "move_page",
        json!({ "slug": "notes/moved", "to": "t", "open": false, "expected_revision": revision }),
    );
    let now = has(&[2, 4, 5, 6, 16]);
    assert_eq!(now[&6]["page"]["source"], "t");

    // Its other facts are as they were.
    ask(
        "remember",
        json!({ "fact": "She plays chess.", "entity": MOVED, "provenance": "chat", "share": true }),
    );
    let now = has(&[2, 3, 4, 5, 6, 16, 17]);
    assert!(
        now[&3]["file"]
            .as_str()
            .unwrap()
            .contains("| She plays chess. |")
    );
    assert_eq!(
        (&now[&17]["fact"]["text"], &now[&17]["fact"]["page"]),
        (&"She plays chess.".into(), &3.into())
    );
    let store = b.records.store();
    let tuba = store
        .snapshot()
        .unwrap()
        .unchecked()
        .get::<Fact>(12, 0)
        .unwrap()
        .unwrap();
    ask(
        "forget",
        json!({ "id": gbrain_save::memory::fact_id(store, 12, &tuba) }),
    );
    let now = has(&[2, 3, 4, 5, 6, 12, 16, 17]);
    // The struck line in the file is all there is of it.
    assert_eq!(now[&12]["gone"], true);
    assert!(
        now[&3]["file"]
            .as_str()
            .unwrap()
            .contains("~~She plays the tuba~~")
    );
}

#[test]
fn a_page_of_a_copy_that_was_deleted_and_restored_has_all_that_came_with_it() {
    let dir = folder("restored");
    let (_, why, ok) = run("copy", &dir.0, &brain_with("s"));
    assert!(ok, "{why}");
    let b = Brain::open(&dir.0).unwrap();
    let ask = |name: &str, more: Value| {
        let mut ask =
            json!({ "slug": MOVED, "source_id": "s", "request_id": more.to_string() + name });
        let given = more.as_object().unwrap().clone();
        ask.as_object_mut().unwrap().extend(given);
        let key = serde_json::from_value(json!({})).unwrap();
        let said = b.command(Caller::local(), key, name, &ask).unwrap();
        assert!(!said["answer"].is_null(), "{name}: {said}");
        said["answer"].clone()
    };
    let without_versions = |mut v: Value| {
        v.as_object_mut().unwrap().remove("versions");
        v
    };
    let (was, seen) = (all_of_it(&b, "s"), bobs(&b, "s"));
    let was = without_versions(was);
    for n in 0..2 {
        ask(
            "delete_page",
            json!({ "force": true, "reason": n.to_string() }),
        );
        ask("restore_page", json!({ "reason": n.to_string() }));
        assert_eq!(without_versions(all_of_it(&b, "s")), was);
        assert_eq!(bobs(&b, "s"), seen);
    }
    assert_eq!(changed(&b, 9).into_keys().collect::<Vec<_>>(), [3]);
    // What is saved under its name after it was deleted is another page.
    ask("delete_page", json!({ "force": true, "reason": "2" }));
    ask("put_page", json!({ "content": "Another Zoe.\n" }));
    let now = changed(&b, 9);
    assert_eq!(now.keys().collect::<Vec<_>>(), [&3, &16]);
    assert_eq!(
        (&now[&3]["current"], &now[&16]["current"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(all_of_it(&b, "s")["facts"], json!([]));
    drop(b);
    let wishes = [
        json!({ "pages": { "after": 0, "most": 2 } }),
        json!({ "pages": { "after": 8, "most": 9 } }),
        json!({ "private_facts": { "after": 0, "most": 9 } }),
    ];
    let (said, why, ok) = run("back", &dir.0, &wishes);
    assert!(ok, "{why}");
    assert_eq!(
        said[1],
        json!({ "pages": [[8, "s", COMPANY, false, false, null]], "next": 8 })
    );
    let others = json!([
        [9, "s", "notes/other", false, false, null],
        [10, "t", "notes/other", false, false, null],
        [11, "ours", "notes/other", false, false, null],
        [16, "s", MOVED, false, false, null]
    ]);
    assert_eq!(said[2], json!({ "pages": others, "next": null }));
    assert_eq!(said[3], json!({ "private_facts": [13], "next": null }));
}

#[test]
fn a_brain_that_is_no_copy_cannot_say_what_to_bring_back() {
    let dir = folder("no-copy");
    drop(gbrain_records::store::Store::open(&dir.0, 1 << 20).unwrap());
    std::fs::write(dir.0.join("search-columns.json"), "{}").unwrap();
    let b = Brain::open(&dir.0).unwrap();
    let said = gbrain_query::back::changed(&b, 0, 9)
        .unwrap_err()
        .to_string();
    assert!(said.contains("not_a_copy"), "{said}");
}

#[test]
fn a_copy_that_went_back_holds_still_and_opens_for_nobody_afterwards() {
    let dir = folder("back");
    let (_, why, ok) = run("copy", &dir.0, &brain());
    assert!(ok, "{why}");
    let ask = json!({ "changed": { "after": 0, "most": 5 } });

    // One that asked and left has closed nothing.
    let (said, why, ok) = run("back", &dir.0, std::slice::from_ref(&ask));
    assert!(ok, "{why}");
    assert_eq!(
        (&said[0]["of"], &said[0]["moved_back"]),
        (&begin()["begin"]["from"], &json!(false))
    );
    assert_eq!(said[0]["access"]["owner"], "alice");
    assert_eq!((said.len(), &said[1]["changed"]), (2, &json!([])));

    // While the brain is open elsewhere, it says so and changes nothing.
    let open = Brain::open(&dir.0).unwrap();
    let (said, why, ok) = run("back", &dir.0, &[ask.clone(), json!({ "done": {} })]);
    assert!(!ok && said.is_empty(), "{said:?} {why}");
    drop(open);
    drop(Brain::open(&dir.0).unwrap());

    let (said, why, ok) = run("back", &dir.0, &[json!({ "do": {} })]);
    assert!(!ok && why.contains("bad_line"), "{said:?} {why}");

    let (said, why, ok) = run("back", &dir.0, &[ask, json!({ "done": {} })]);
    assert!(ok, "{why}");
    assert_eq!(said[2], json!({ "moved_back": true }));
    let why = Brain::open(&dir.0).err().unwrap().to_string();
    assert!(why.contains("moved_back"), "{why}");
    // Who was stopped right after it asks again, and hears that it is done.
    let (said, why, ok) = run("back", &dir.0, &[]);
    assert!(ok, "{why}");
    assert_eq!(said[0]["moved_back"], true);
}

/// A program that starts while somebody has the brain waits a moment for it. If it got the brain after that, it would confirm saves that the other brain never gets.
#[test]
fn whoever_waited_for_a_copy_that_went_back_is_told_so_too() {
    let dir = copied("back-waited");
    let mut back = Command::new(PROGRAM)
        .arg("back")
        .arg(&dir.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut said = BufReader::new(back.stdout.take().unwrap()).lines();
    assert!(said.next().unwrap().unwrap().contains("\"moved_back\":false"));
    // They come one after the other, so some of them wait when it ends.
    let waiting: Vec<_> = (0..10)
        .map(|n| {
            let dir = dir.0.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(20 * n));
                Brain::open(&dir).err().map(|e| e.to_string())
            })
        })
        .collect();
    std::thread::sleep(std::time::Duration::from_millis(200));
    writeln!(back.stdin.take().unwrap(), "{}", json!({ "done": {} })).unwrap();
    assert!(said.next().unwrap().unwrap().contains("\"moved_back\":true"));
    assert!(back.wait().unwrap().success());
    let told: Vec<_> = waiting
        .into_iter()
        .map(|w| w.join().unwrap().expect("a brain that went back was opened"))
        .collect();
    assert!(told.iter().all(|w| w.contains("moved_back") || w.contains("brain_in_use")), "{told:?}");

    // And one that waited when the file wasn't there yet, and gets the brain after that.
    let dir = copied("back-waited-before");
    let held = gbrain_records::store::Store::hold(&dir.0).unwrap();
    let at = dir.0.clone();
    let waits = std::thread::spawn(move || Brain::open(&at).err().map(|e| e.to_string()));
    std::thread::sleep(std::time::Duration::from_millis(50));
    std::fs::write(dir.0.join("moved-back.json"), "{}").unwrap();
    drop(held);
    let why = waits.join().unwrap().expect("a brain that went back was opened");
    assert!(why.contains("moved_back"), "{why}");
}

/// Release 0.60.897.0 asks whether its brain was left, waits for it after that, and opens it without asking again.
#[test]
fn an_older_program_that_waited_does_not_get_a_brain_that_was_left() {
    let older = |dir: &std::path::Path| {
        let dir = dir.to_path_buf();
        std::thread::spawn(move || {
            let (mut got_it, until) = (false, std::time::Instant::now() + std::time::Duration::from_secs(4));
            while std::time::Instant::now() < until {
                let was_left = dir.join("moved-back.json").exists();
                got_it |= !was_left && gbrain_records::store::Store::hold(&dir).is_ok();
            }
            got_it
        })
    };
    let dir = copied("back-older");
    let mut back = Command::new(PROGRAM).arg("back").arg(&dir.0).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut said = BufReader::new(back.stdout.take().unwrap()).lines();
    assert!(said.next().unwrap().unwrap().contains("\"moved_back\":false"));
    let waiting: Vec<_> = (0..8).map(|_| older(&dir.0)).collect();
    std::thread::sleep(std::time::Duration::from_millis(300));
    writeln!(back.stdin.take().unwrap(), "{}", json!({ "done": {} })).unwrap();
    assert!(said.next().unwrap().unwrap().contains("\"moved_back\":true"));
    assert!(waiting.into_iter().all(|w| !w.join().unwrap()), "an older program opened a brain that went back");
    assert!(back.wait().unwrap().success());

    // Killed before that was certain, it hasn't left: an older program may have got the brain, and what was saved there isn't back.
    let dir = copied("back-killed");
    let mut back = Command::new(PROGRAM).arg("back").arg(&dir.0).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    writeln!(back.stdin.take().unwrap(), "{}", json!({ "done": {} })).unwrap();
    while !dir.0.join("moved-back.json").exists() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    back.kill().unwrap();
    back.wait().unwrap();
    assert!(Brain::open(&dir.0).is_err());
    let (said, why, ok) = run("back", &dir.0, &[json!({ "done": {} })]);
    assert!(ok && said[0]["moved_back"] == false && said[1]["moved_back"] == true, "{said:?} {why}");
    let (said, why, ok) = run("back", &dir.0, &[]);
    assert!(ok && said[0]["moved_back"] == true, "{said:?} {why}");

    // While another one is at its end, this waits for that. And a file that can't be read doesn't say that everything is back.
    let dir = copied("back-leaving");
    let held = gbrain_records::store::Store::hold(&dir.0).unwrap();
    std::fs::write(dir.0.join("moved-back.json"), json!({ "leaving": true }).to_string()).unwrap();
    let at = dir.0.clone();
    let second = std::thread::spawn(move || run("back", &at, &[]));
    std::thread::sleep(std::time::Duration::from_millis(700));
    assert!(!second.is_finished(), "it said that everything was back before that was certain");
    std::fs::write(dir.0.join("moved-back.json"), "{}").unwrap();
    drop(held);
    let (said, why, ok) = second.join().unwrap();
    assert!(ok && said[0]["moved_back"] == true, "{said:?} {why}");
    std::fs::write(dir.0.join("moved-back.json"), "").unwrap();
    let (said, _, ok) = run("back", &dir.0, &[]);
    assert!(!ok && said.is_empty(), "{said:?}");

    // Without what was saved here: one that looked before the file was there is still opening the brain, and others wait for it.
    let dir = copied("given-up-older");
    let opening = gbrain_records::store::Store::hold(&dir.0).unwrap();
    let waiting: Vec<_> = (0..8).map(|_| older(&dir.0)).collect();
    std::thread::sleep(std::time::Duration::from_millis(300));
    std::fs::write(dir.0.join("moved-back.json"), json!({ "given_up": true }).to_string()).unwrap();
    let leave = Command::new(PROGRAM).arg("leave").arg(&dir.0).stdout(Stdio::null()).spawn().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(700));
    let gone = std::time::Instant::now();
    drop(opening);
    assert!(leave.wait_with_output().unwrap().status.success());
    assert!(gone.elapsed() >= std::time::Duration::from_secs(1), "nobody kept it until the last one had looked");
    assert!(waiting.into_iter().all(|w| !w.join().unwrap()), "an older program opened a brain that was given up");
    let why = Brain::open(&dir.0).err().unwrap().to_string();
    assert!(why.contains("given_up"), "{why}");
    // Who finds it free says so itself, also when a way back was killed at its end. One that has ended stays one.
    for (said, says) in [(None, "given_up"), (Some(json!({ "leaving": true })), "given_up"), (Some(json!({})), "moved_back")] {
        let dir = copied(&format!("left-{}", said.as_ref().map_or(0, |s| s.to_string().len())));
        if let Some(said) = said {
            std::fs::write(dir.0.join("moved-back.json"), said.to_string()).unwrap();
        }
        assert!(Command::new(PROGRAM).arg("leave").arg(&dir.0).stdout(Stdio::null()).status().unwrap().success());
        let why = Brain::open(&dir.0).err().unwrap().to_string();
        assert!(why.contains(says), "{says}: {why}");
    }
    // It isn't one that has everything from here.
    let (said, why, ok) = run("back", &dir.0, &[]);
    assert!(!ok && said.is_empty() && why.contains("given_up"), "{said:?} {why}");
}

/// The lines that bring a copy of `was` up to date with `is`, with the pages and facts of `again` once more.
fn what_changed(was: &[Value], is: &[Value], again: &[u64]) -> Vec<Value> {
    let id = |l: &Value| l["page"]["id"].as_u64().or(l["fact"]["id"].as_u64());
    let by_id = |all: &[Value]| -> std::collections::BTreeMap<u64, Value> {
        all.iter()
            .filter_map(|l| Some((id(l)?, l.clone())))
            .collect()
    };
    let (had, has) = (by_id(was), by_id(is));
    let mut ids: std::collections::BTreeSet<u64> = (had.keys().chain(has.keys()).copied())
        .filter(|n| had.get(n) != has.get(n))
        .chain(again.iter().copied())
        .collect();
    // A page comes with the facts on it.
    let on = |l: &Value| l["fact"]["fact"]["page"].as_u64().filter(|p| *p != 0);
    for l in was.iter().chain(is).chain(was).chain(is) {
        if let (Some(p), Some(n)) = (on(l), id(l))
            && (ids.contains(&p) || ids.contains(&n))
        {
            ids.extend([p, n]);
        }
    }
    let mut out = vec![is[0].clone(), json!({ "gone": { "ids": ids } })];
    let rest = is[1..].iter();
    out.extend(
        rest.filter(|l| id(l).is_none_or(|n| ids.contains(&n)))
            .cloned(),
    );
    out
}
fn texts_in(repo: &Path) -> String {
    let mut c = Command::new("git");
    c.current_dir(repo)
        .args(["cat-file", "--batch", "--batch-all-objects", "--unordered"]);
    String::from_utf8_lossy(&c.output().unwrap().stdout).into_owned()
}

#[test]
fn a_copy_is_brought_up_to_date_as_often_as_somebody_asks() {
    let dir = folder("up-to-date");
    let mut first = brain();
    first[0]["begin"]["goes_on"] = true.into();
    let end = first.split_off(9);
    first.extend((20..40).map(|n| {
        let text = format!("Note {n} of the first day.");
        page(n, &format!("notes/{n}"), n % 7 == 0, &text)
    }));
    first.extend(end.into_iter().map(|mut l| {
        if let Some(id) = l["fact"]["id"].as_u64() {
            l["fact"]["id"] = (id + 5000).into();
        }
        l
    }));
    let (_, why, ok) = run("copy", &dir.0, &first);
    assert!(ok, "{why}");

    let at = |all: &[Value], n: u64| {
        let found = all.iter().position(|l| l["page"]["id"] == n);
        found.unwrap()
    };
    let mut second = first.clone();
    second[0]["begin"]["from"]["pages"] = 41.into();
    // One gets private, one is open now, one is gone, one has another name and text, and one is deleted.
    for (n, private) in [(22, true), (21, false)] {
        second[at(&first, n)] = page(n, &format!("notes/{n}"), private, &format!("Now {n}."));
    }
    second.remove(at(&second, 23));
    let i = at(&second, 24);
    second[i] = page(24, "elsewhere/24", false, "It has moved.");
    let i = at(&second, 25);
    second[i]["page"]["page"]["deleted_at"] = "2026-02-02T00:00:00Z".into();
    // Two are new: one under the name of the one that went, and one in a new source.
    let i = at(&second, 39);
    let mut there = page(41, "a", false, "In the new source.");
    there["page"]["page"]["source"] = "new".into();
    second.splice(
        i + 1..=i,
        [page(40, "notes/23", true, "Another one."), there],
    );
    second.retain(|l| l["source"]["id"] != "hers" && l["fact"]["id"] != 5013);
    second.insert(2, json!({ "source": { "id": "new" } }));
    second.insert(2, json!({ "member": { "id": "carol" } }));
    let i = second.iter().position(|l| l["purged"].is_object()).unwrap();
    second[i] = json!({ "purged": { "source": "s", "content_hash": "def" } });

    let changes = what_changed(&first, &second, &[]);
    // Without room it isn't begun, so the copy stays as it was.
    let why = on_a_disk_that_fills(change_on, 0, &dir.0, &changes).0;
    assert!(why.unwrap_err().starts_with("disk_full: "));
    assert_eq!(differ(&compared(&dir.0, &first)), (0, 0));
    for times in 1..4 {
        let why = on_a_disk_that_fills(change_on, times, &dir.0, &changes).0;
        let why = why.unwrap_err();
        assert!(
            why.contains("disk_full: ") && !why.contains("whole"),
            "{why}"
        );
        assert!(
            run("compare", &dir.0, &second)
                .1
                .contains("copy_not_finished")
        );
    }
    // Stopped after its first pages, it's no brain, and nothing but the changes goes on with it.
    assert!(!run("change", &dir.0, &changes[..8]).2);
    assert!(Brain::open(&dir.0).is_err());
    assert!(run("copy", &dir.0, &second).1.contains("copy_not_finished"));
    // A Git that was killed with it left these.
    let left = || {
        for lock in ["refs/heads/main.lock", "HEAD.lock", "index.lock"] {
            std::fs::write(dir.0.join("files/s/.git").join(lock), "").unwrap();
        }
    };
    left();
    let (said, why, ok) = run("change", &dir.0, &changes);
    assert!(ok, "{why}");
    let said = said.last().unwrap();
    assert_eq!(said["whole"], true);
    // The round that was stopped has taken the old ones out already.
    let rows = &said["rows"];
    assert_eq!(
        (&rows["before"]["pages"], &rows["after"]["pages"]),
        (&json!(0), &json!(7))
    );

    let (said, why, ok) = run("compare-some", &dir.0, &changes);
    assert!(ok, "{why}");
    assert_eq!(differ(said.last().unwrap()), (0, 0), "{said:?}");
    let s = dir.0.join("files/s");
    assert!(texts_in(&s).contains("Note 22 of the first day."));
    left();
    let (_, why, ok) = run("tidy-copy", &dir.0, &[]);
    assert!(ok, "{why}");
    assert!(!texts_in(&s).contains("Note 22 of the first day."));
    assert_eq!(git(&s, &["rev-list", "--count", "HEAD"]).trim(), "1");
    assert_eq!(git(&s, &["status", "--porcelain"]), "");
    assert!(!dir.0.join("files/hers").exists());
    let same = compared(&dir.0, &second);
    assert_eq!(differ(&same), (0, 0), "{same}");

    // What isn't as it should be is found among the few that are compared too.
    let mut other = changes.clone();
    let i = at(&other, 24);
    other[i] = page(24, "elsewhere/24", true, "It has moved.");
    let (said, ..) = run("compare-some", &dir.0, &other);
    assert_ne!(differ(said.last().unwrap()).0, 0);
    other = changes.clone();
    other[1]["gone"]["ids"] = json!([30]);
    let (said, ..) = run("compare-some", &dir.0, &other);
    assert_eq!(differ(said.last().unwrap()), (0, 1), "{said:?}");

    // Back to how it was, which is a change like any other.
    let (_, why, ok) = run("change", &dir.0, &what_changed(&second, &first, &[]));
    assert!(ok, "{why}");
    assert!(run("tidy-copy", &dir.0, &[]).2);
    let same = compared(&dir.0, &first);
    assert_eq!(differ(&same), (0, 0), "{same}");
    let (_, why, ok) = run("change", &dir.0, &what_changed(&first, &second, &[]));
    assert!(ok, "{why}");

    // Search finds what is there now, and once somebody has saved in it, it's no copy to bring up to date any more.
    let b = Brain::open(&dir.0).unwrap();
    let bob = Caller {
        member: Some("bob".into()),
        ..Caller::default()
    };
    let everything = b.records.store().newest().readable(&bob);
    let found = |words: &str| {
        let hits = b.indexes.search_text(words, &everything, 100).unwrap();
        hits.hits.iter().map(|h| h.page).collect::<Vec<_>>()
    };
    assert_eq!(found("moved"), [24]);
    assert_eq!(found("23"), Vec::<u32>::new());
    let new = json!({ "slug": "notes/new", "source_id": "s", "content": "New here.", "request_id": "one" });
    let key = serde_json::from_value(json!({})).unwrap();
    let done = b.command(Caller::local(), key, "put_page", &new).unwrap();
    assert_eq!(done["answer"]["state"], "committed", "{done}");
    drop(b);
    let (_, why, ok) = run("change", &dir.0, &what_changed(&second, &first, &[]));
    assert!(!ok && why.contains("copy_was_used"), "{why}");
}
