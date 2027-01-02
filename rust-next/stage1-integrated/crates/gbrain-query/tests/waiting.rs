//! The owner can see what the indexes still lack, and have it finished. What can't be finished is named.

use gbrain_query::{Ask, Mode};
use gbrain_query::brain::{Brain, Columns, Count, Embeddings, indexed};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Fact, Origin, Page};
use gbrain_records::store::Error;
use gbrain_steps::name_key;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn folder(name: &str) -> Folder {
    let dir = std::env::temp_dir().join(format!("gbrain-waiting-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    Folder(dir)
}

fn page(slug: &str, passages: &[&str]) -> Change {
    Change::PutPage {
        page: Page { source: "s".into(), slug: slug.into(), kind: "note".into(), title: slug.into(), revision: passages.concat(), content_hash: passages.concat(), ..Page::default() },
        body: Body { truth: passages.join("\n\n"), ..Body::default() },
        chunks: passages.iter().map(|t| Chunk { text: (*t).into(), ..Chunk::default() }).collect(),
        links: vec![],
        entries: vec![],
        expected_revision: None,
        at: "2026-01-01T00:00:00Z".into(),
    }
}

fn near(passages: u32) -> Embeddings {
    [("m".into(), (0..passages).map(|n| (n, vec![1.0, 0.1])).collect())].into()
}

fn found(brain: &Brain, word: &str) -> Vec<String> {
    let ask: Ask = serde_json::from_value(json!({ "text": word, "mode": "keyword", "limit": 10 })).unwrap();
    let answer = brain.search().query(&Caller::local(), &ask).unwrap();
    let mut slugs: Vec<String> = answer.results.into_iter().map(|r| r.citation.slug).collect();
    slugs.sort();
    slugs
}

fn count(saved: usize, indexed: usize) -> Count {
    Count { saved, indexed, waiting: saved - indexed }
}

#[test]
fn what_waits_is_counted_and_finished_or_named() {
    let dir = folder("count");
    let brain = Brain::create(&dir.0, &[("m".into(), 2)].into()).unwrap();
    // A letter with its accent, and the letter with the mark after it: two names, each kept as it came.
    let names = ["notes/caf\u{e9}", "notes/cafe\u{301}"];
    for name in names {
        brain.save(&page(name, &["a kettle", "a teapot"]), &near(2)).unwrap();
    }
    let done = brain.waiting().unwrap();
    assert_eq!((&done.pages, &done.vectors["m"], done.unfinished, done.files_read), (&count(2, 2), &count(4, 4), 0, true));
    assert_eq!(brain.finish().unwrap(), done);
    let mut sorted = names;
    sorted.sort_unstable();
    assert_eq!(found(&brain, "kettle"), sorted);

    // One without any embedding, and one that lacks the second.
    brain.save(&page("none", &["a kettle"]), &Embeddings::new()).unwrap();
    brain.save(&page("half", &["a kettle", "a cup"]), &near(1)).unwrap();
    let left = brain.waiting().unwrap();
    assert_eq!((&left.pages, &left.vectors["m"], left.unfinished), (&count(4, 4), &count(7, 5), 2));
    let Err(Error::Refused(why)) = brain.finish() else { panic!("it finished") };
    assert!(why.starts_with("not_finished: 2 pages") && why.contains("s/none") && why.contains("s/half"), "{why}");
    brain.save(&page("none", &["a kettle"]), &near(1)).unwrap();
    brain.save(&page("half", &["a kettle", "a cup"]), &near(2)).unwrap();
    assert_eq!(brain.finish().unwrap().vectors["m"], count(7, 7));

    // A page that reached the store and not the indexes.
    brain.records.engine().commit(&page("late", &[]), None).unwrap();
    assert_eq!(brain.waiting().unwrap().pages, count(5, 4));
    assert_eq!(brain.finish().unwrap().pages, count(5, 5));

    // A correction without its embeddings isn't covered by the old ones. A deleted or purged page doesn't wait.
    brain.save(&page("half", &["a saucer", "a cup"]), &Embeddings::new()).unwrap();
    assert_eq!(brain.waiting().unwrap().first, ["s/half"]);
    assert!(!found(&brain, "kettle").contains(&"half".into()));
    brain.save(&Change::DeletePage { source: "s".into(), slug: "half".into(), at: "2026-01-02T00:00:00Z".into() }, &Embeddings::new()).unwrap();
    let id = brain.records.engine().store.snapshot().unwrap().unchecked().page_at("s", "none").unwrap().unwrap();
    brain.save(&Change::PurgePage { page: id }, &Embeddings::new()).unwrap();
    assert_eq!(brain.finish().unwrap().pages, count(3, 3));
}

#[test]
fn both_commands_work_on_a_brain_that_runs_and_on_one_that_does_not() {
    let dir = folder("program");
    let brain = Brain::create(&dir.0, &[("m".into(), 2)].into()).unwrap();
    brain.save(&page("whole", &["a kettle"]), &near(1)).unwrap();
    brain.flush().unwrap();
    drop(brain);
    let run = |command: &str| {
        let out = Command::new(PROGRAM).arg(command).arg(&dir.0).output().unwrap();
        let text = if out.status.success() { &out.stdout } else { &out.stderr };
        (out.status.success(), serde_json::from_slice::<Value>(text).unwrap())
    };
    let mut running = None;
    for _ in 0..2 {
        let (ok, said) = run("waiting");
        assert!(ok && said["waiting"]["pages"] == json!({ "saved": 1, "indexed": 1, "waiting": 0 }), "{said}");
        assert_eq!(run("finish"), (true, json!({ "finished": said["waiting"] })));
        running.get_or_insert_with(|| {
            let child = Command::new(PROGRAM).arg("serve").arg(&dir.0).stdout(std::process::Stdio::null()).spawn().unwrap();
            while !dir.0.join("engine.sock").exists() {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            child
        });
    }
    assert!(run("stop").0);
    running.unwrap().wait().unwrap();
    let brain = Brain::open(&dir.0).unwrap();
    brain.save(&page("bare", &["a cup"]), &Embeddings::new()).unwrap();
    brain.flush().unwrap();
    drop(brain);
    let (ok, said) = run("finish");
    assert!(!ok && said["error"]["code"] == "not_finished" && said["error"]["message"].as_str().unwrap().contains("s/bare"), "{said}");
    assert_eq!(run("waiting").1["waiting"]["first"], json!(["s/bare"]));

    // A keyword list that can't be read is made again. Nobody has to pay for embeddings because of it.
    let brain = Brain::open(&dir.0).unwrap();
    brain.save(&page("bare", &["a cup"]), &near(1)).unwrap();
    brain.flush().unwrap();
    drop(brain);
    std::fs::write(dir.0.join("search/text/files"), "damaged").unwrap();
    let (ok, said) = run("finish");
    assert!(!ok && said["error"]["code"] == "index_file_unread" && !said.to_string().contains("embeddings"), "{said}");
    assert_eq!(run("finish"), (true, json!({ "finished": { "pages": count(2, 2), "vectors": { "m": count(2, 2) }, "unfinished": 0, "first": [], "files_read": true } })));
}

/// The files under a folder that hold this text.
fn holding(dir: &Path, text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(holding(&path, text));
        } else if std::fs::read(&path).is_ok_and(|b| b.windows(text.len()).any(|w| w == text.as_bytes())) {
            out.push(path.file_name().unwrap().to_string_lossy().into_owned());
        }
    }
    out
}

#[test]
fn a_purge_names_the_pages_that_go_with_it_and_these_can_be_purged_by_name() {
    let dir = folder("purge-names");
    std::fs::create_dir_all(&dir.0).unwrap();
    let (root, changes, vectors) = (dir.0.join("brain"), dir.0.join("changes"), dir.0.join("vectors"));
    std::fs::write(&vectors, "").unwrap();
    let brain = Brain::create(&root, &[("m".into(), 2)].into()).unwrap();
    brain.save(&page("first", &["quagswick kettle"]), &near(1)).unwrap();
    for (made, from) in [("second", "first"), ("third", "second")] {
        let mut change = page(made, &["quagswick summary"]);
        let Change::PutPage { page, .. } = &mut change else { unreachable!() };
        page.taken_from = vec![Origin { source: "s".into(), slug: from.into(), stays: false }];
        brain.save(&change, &near(1)).unwrap();
    }
    brain.flush().unwrap();
    drop(brain);
    let purge = |slug: &str| {
        std::fs::write(&changes, json!({ "purge": { "source": "s", "slug": slug } }).to_string()).unwrap();
        let out = Command::new(PROGRAM).arg("load").arg(&root).arg("--changes").arg(&changes).arg("--vectors").arg(&vectors).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect::<Vec<Value>>()
    };
    let still_in = json!(["git_history", "older_backups", "free_space"]);
    let said = purge("first");
    assert_eq!(said[0], json!({ "purged": "s/first", "deleted_for_good": ["s/second", "s/third"] }));
    assert_eq!(said[1]["still_in"], still_in);
    // The answer said where it can still be. The indexes have nothing of it.
    let in_indexes = |text: &str| holding(&root.join("search"), text);
    assert_eq!(in_indexes("quagswick"), [""; 0]);
    assert_eq!(found(&Brain::open(&root).unwrap(), "quagswick"), [""; 0]);
    for slug in ["second", "third"] {
        let said = purge(slug);
        assert_eq!((&said[0], &said[1]["still_in"]), (&json!({ "purged": format!("s/{slug}"), "deleted_for_good": [], "were_deleted": 1 }), &still_in));
    }
    // A purge by number says the same.
    let brain = Brain::open(&root).unwrap();
    let number = brain.save(&page("fourth", &["quagswick lid"]), &near(1)).unwrap()["page"].clone();
    brain.flush().unwrap();
    drop(brain);
    std::fs::write(&changes, json!({ "change": { "PurgePage": { "page": number } } }).to_string()).unwrap();
    let out = Command::new(PROGRAM).arg("load").arg(&root).arg("--changes").arg(&changes).arg("--vectors").arg(&vectors).output().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap()["still_in"], still_in);
    assert_eq!(in_indexes("quagswick"), [""; 0]);
    // A purge that finds nothing says so, or somebody believes that the text is gone.
    let brain = Brain::open(&root).unwrap();
    let words = |text: &str| json!({ "source": "s", "subject": "lid", "text": text });
    let fact = json!({ "PutFact": { "fact": { "source": "s", "subject": "lid", "text": "the lid is blue", "visibility": "world" }, "page": null, "about": null } });
    brain.save(&serde_json::from_value(fact).unwrap(), &Embeddings::new()).unwrap();
    let fifth = brain.save(&page("fifth", &["a kept cup"]), &near(1)).unwrap()["page"].as_u64().unwrap();
    brain.flush().unwrap();
    drop(brain);
    for (line, why) in [
        (json!({ "purge": { "source": "s", "slug": "third" } }), "there is no page s/third"),
        (json!({ "change": { "PurgePage": { "page": number } } }), "no page with this number"),
        (json!({ "change": { "PurgePage": { "page": fifth + (1u64 << 32) } } }), "no page with this number"),
        (json!({ "change": { "PurgeFact": words("the lid is blue!") } }), "exactly these words"),
        (json!({ "change": { "PurgeFact": words("the lid is blue") } }), ""),
    ] {
        std::fs::write(&changes, line.to_string()).unwrap();
        let out = Command::new(PROGRAM).arg("load").arg(&root).arg("--changes").arg(&changes).arg("--vectors").arg(&vectors).output().unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success() == why.is_empty() && said.contains(why), "{line}: {said}");
    }
    assert_eq!(serde_json::to_value(Brain::open(&root).unwrap().waiting().unwrap()).unwrap()["unfinished"], 0, "a page with a number like the one that isn't there stays whole");
    let brain = Brain::open(&root).unwrap();
    assert_eq!(found(&brain, "quagswick"), [""; 0]);
    let now = brain.records.engine().store.snapshot().unwrap();
    let mut facts = Vec::new();
    now.unchecked().scan::<Fact>((0, 0), None, |_, _, f| { facts.push(f.text); Ok(true) }).unwrap();
    assert_eq!(facts, [""; 0]);
}

#[test]
fn nobody_else_can_open_the_socket_or_the_folder_of_a_new_brain() {
    let dir = folder("socket");
    std::fs::create_dir_all(&dir.0).unwrap();
    let root = dir.0.join("b");
    let with_no_umask = |args: &str| Command::new("sh").args(["-c", &format!("umask 000; exec \"$0\" {args}"), PROGRAM]).arg(&root).args(["--columns", "{}"]).stdout(std::process::Stdio::null()).spawn().unwrap();
    assert!(with_no_umask("create \"$@\"").wait().unwrap().success());
    let open_to_others = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|m| m.permissions().mode() & 0o077 != 0);
    assert!(!open_to_others(&root));
    // As if the folder had been opened to others since.
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o777)).unwrap();
    let mut running = with_no_umask("serve \"$1\"");
    while !root.join("engine.sock").exists() {}
    let open = open_to_others(&root.join("engine.sock"));
    running.kill().unwrap();
    running.wait().unwrap();
    assert!(!open);
}

#[test]
fn a_new_brain_never_replaces_one_that_lost_its_list_of_embeddings() {
    let dir = folder("list-lost");
    let columns: Columns = [("m".into(), 2)].into();
    let brain = Brain::create(&dir.0, &columns).unwrap();
    brain.save(&page("kept", &["a kettle"]), &near(1)).unwrap();
    brain.flush().unwrap();
    drop(brain);
    let (list, away) = (dir.0.join("search-columns.json"), dir.0.join("away"));
    std::fs::rename(&list, &away).unwrap();
    for refused in [Brain::create(&dir.0, &Columns::new()).err(), Brain::open(&dir.0).err()] {
        assert!(matches!(&refused, Some(Error::Refused(why)) if why.contains("search-columns.json")), "{refused:?}");
    }
    std::fs::rename(&away, &list).unwrap();
    assert_eq!(Brain::open(&dir.0).unwrap().waiting().unwrap().vectors["m"], count(1, 1));
}

#[test]
fn a_purged_page_and_what_was_made_from_it_are_gone_from_what_is_held_in_memory() {
    let dir = folder("purged");
    let brain = Brain::create(&dir.0, &Columns::new()).unwrap();
    let first = brain.save(&page("lix-example", &["The kettle whistles"]), &Embeddings::new()).unwrap();
    let mut summary = page("summary", &["Something whistles"]);
    if let Change::PutPage { page, .. } = &mut summary {
        page.taken_from = vec![Origin { source: "s".into(), slug: "lix-example".into(), stays: false }];
    }
    let made = brain.save(&summary, &Embeddings::new()).unwrap();
    let pages = [first, made].map(|s| s["page"].as_u64().unwrap() as u32);
    let held = |brain: &Brain| {
        let search = brain.search();
        let names = ["lix-example", "summary"].map(|n| search.lookup.unwrap().named(&name_key(n), &pages.into()).len());
        (names, search.indexes.text().pages().len())
    };
    assert_eq!(held(&brain), ([1, 1], 2));
    brain.save(&Change::PurgePage { page: pages[0].into() }, &Embeddings::new()).unwrap();
    assert_eq!(held(&brain), ([0, 0], 0));
    drop(brain);
    assert_eq!(held(&Brain::open(&dir.0).unwrap()), ([0, 0], 0));
}

#[test]
fn what_a_page_of_a_service_said_before_is_there_and_once_purged_its_item_is_known() {
    let dir = folder("item");
    let brain = Brain::create(&dir.0, &Columns::new()).unwrap();
    let put = |slug: &str, text: &str, header: Value| {
        let mut change = page(slug, &[text]);
        let Change::PutPage { page, .. } = &mut change else { unreachable!() };
        page.frontmatter = header;
        brain.save(&change, &Embeddings::new()).unwrap();
    };
    let save = |slug: &str, text: &str, by: &str| put(slug, text, json!({ "collector_item": "post/1", "ingested_via": by }));
    for text in ["first", "second", "third"] {
        save("post", text, "connector:collector");
    }
    let texts = |back| brain.saved_text("s", "post", back).unwrap()["texts"].as_array().unwrap().iter().map(|t| t["truth"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!((texts(0), texts(1)), (vec!["second".to_owned(), "first".into()], vec!["first".to_owned()]));
    // One that was deleted and is brought back is a new page, and what the deleted one said comes after its own.
    brain.save(&Change::DeletePage { source: "s".into(), slug: "post".into(), at: "2026-01-02T00:00:00Z".into() }, &Embeddings::new()).unwrap();
    save("post", "fourth", "connector:collector");
    assert_eq!((texts(0), texts(2)), (["third", "second", "first"].map(str::to_owned).to_vec(), vec!["first".to_owned()]));
    assert_eq!(brain.saved_text("s", "post", 0).unwrap()["texts"][0]["deleted"], true);
    assert_eq!(brain.saved_text("s", "nothing", 0).unwrap(), json!({ "texts": [], "next": null }));

    // The hash of {"collector_item":"post/1"}. A page that somebody else wrote with that line stands for no item.
    let item = ["item:55a1ec0818578bfc51f758e9f37c27891e0eab233f8e9ade82d9be85a34ca550".to_owned()];
    save("mine", "my own", "put_page");
    brain.purge("s", "mine").unwrap();
    assert_eq!(brain.were_purged("s", &item).unwrap(), [false]);
    brain.purge("s", "post").unwrap();
    assert_eq!(brain.were_purged("s", &item).unwrap(), [true]);

    // Saved again without its header, also with the same words, it is still the item's page. Another connector's name for itself counts too.
    let second = ["item:8c078e2d096168b09340c8735e557d5de9a304f41ec87b8e023de12c7bc9aafe".to_owned()];
    put("second", "words", json!({ "collector_item": "post/2", "ingested_via": "connector:front" }));
    put("second", "words", json!({}));
    assert_eq!(brain.saved_text("s", "second", 0).unwrap()["texts"][0]["frontmatter"]["collector_item"], "post/2");
    put("second", "other words", json!({}));
    brain.purge("s", "second").unwrap();
    assert_eq!(brain.were_purged("s", &second).unwrap(), [true]);
}

#[test]
fn a_page_that_is_never_embedded_is_found_by_its_words_and_lacks_nothing() {
    let dir = folder("words-only");
    let brain = Brain::create(&dir.0, &[("m".into(), 2)].into()).unwrap();
    let marked = |slug: &str, marker: Value| {
        let mut change = page(slug, &["a robot arm"]);
        let Change::PutPage { page, .. } = &mut change else { unreachable!() };
        page.frontmatter = json!({ "embed_skip": marker });
        change
    };
    brain.save(&page("notes/plain", &["a robot leg"]), &near(1)).unwrap();
    for (slug, marker) in [("notes/big", json!({ "reason": "oversized" })), ("notes/mine", json!(true)), ("notes/off", json!(false))] {
        brain.save(&marked(slug, marker), &[].into()).unwrap();
    }
    assert_eq!(found(&brain, "arm"), ["notes/big", "notes/mine", "notes/off"]);
    let waiting = brain.finish().unwrap();
    assert_eq!((waiting.unfinished, waiting.pages, &waiting.vectors["m"]), (0, count(4, 4), &count(1, 1)));
    let ask: Ask = serde_json::from_value(json!({ "text": "robot", "mode": "hybrid", "column": "m", "vector": [1.0, 0.1], "limit": 10 })).unwrap();
    let answer = || brain.search().query(&Caller::local(), &ask).unwrap();
    let a = answer();
    assert!(a.finished && a.degraded.is_empty() && a.results.len() == 4, "{:?}", a.degraded);
    // Nothing is missing either where no page is to have an embedding.
    let dir = folder("words-only-all");
    let only = Brain::create(&dir.0, &[("m".into(), 2)].into()).unwrap();
    only.save(&marked("notes/mine", json!(true)), &[].into()).unwrap();
    let a = only.search().query(&Caller::local(), &Ask { mode: Mode::Vector, ..serde_json::from_value(json!({ "text": "robot", "column": "m", "vector": [1.0, 0.1], "limit": 10 })).unwrap() }).unwrap();
    assert_eq!((a.results.len(), a.mode, a.finished, a.degraded.len()), (0, Mode::Vector, true, 0));
    // Without the marker the embedding is missing again.
    brain.save(&page("notes/mine", &["a robot arm"]), &[].into()).unwrap();
    assert_eq!(answer().degraded[0].reason, "embeddings_missing");
    assert!(brain.finish().is_err());
}

/// The same pages have other numbers then, and their embeddings were paid for.
#[test]
fn a_store_that_is_made_again_keeps_the_embeddings() {
    let dir = folder("made-again");
    std::fs::create_dir_all(&dir.0).unwrap();
    let root = dir.0.join("brain");
    let brain = Brain::create(&root, &[("m".into(), 2)].into()).unwrap();
    brain.save(&page("one", &["a red kettle", "and its lid"]), &[("m".into(), vec![(0, vec![1.0, 0.0]), (1, vec![0.0, 1.0])])].into()).unwrap();
    brain.flush().unwrap();
    let of = brain.records.of();
    drop(brain);
    let other = gbrain_search::Of { made: of.made ^ 1, ..of };
    drop(gbrain_search::Indexes::open(&root.join("search"), other, &[("m", 2)]).unwrap());
    let left = Brain::open(&root).unwrap().waiting().unwrap();
    assert_eq!((left.unfinished, &left.vectors["m"]), (0, &count(2, 2)));
}

/// The words are on the disk already, and the vectors are still those of the store before.
#[test]
fn a_crash_while_the_embeddings_are_taken_over_loses_none() {
    let dir = folder("made-again-crash");
    std::fs::create_dir_all(&dir.0).unwrap();
    let root = dir.0.join("brain");
    let brain = Brain::create(&root, &[("m".into(), 2)].into()).unwrap();
    let chunks = ["a red kettle", "and its lid"];
    let saved = brain.save(&page("one", &chunks), &[("m".into(), vec![(0, vec![1.0, 0.0]), (1, vec![0.0, 1.0])])].into()).unwrap();
    brain.flush().unwrap();
    let number = saved["page"].as_u64().unwrap();
    let row = brain.records.now().unwrap().page(number).unwrap().unwrap();
    let of = brain.records.of();
    drop(brain);
    let other = gbrain_search::Of { made: of.made ^ 1, ..of };
    drop(gbrain_search::Indexes::open(&root.join("search"), other, &[("m", 2)]).unwrap());
    let cut = gbrain_search::Indexes::open(&root.join("search"), of, &[("m", 2)]).unwrap();
    let text = indexed(&row.title, chunks.iter().copied());
    let text: Vec<(u32, &str)> = text.iter().map(|(n, t)| (*n, t.as_str())).collect();
    cut.put_text(number as u32, row.text_lsn, &text).unwrap();
    cut.text().flush().unwrap();
    drop(cut);
    for _ in 0..2 {
        let left = Brain::open(&root).unwrap().waiting().unwrap();
        assert_eq!((left.unfinished, &left.vectors["m"]), (0, &count(2, 2)));
    }
}
