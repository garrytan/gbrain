//! What was saved without an embedding is found, embedded once, and never taken for something else.

use gbrain_query::Ask;
use gbrain_query::brain::{Brain, Embeddings};
use gbrain_query::embed::{Left, Made, Passage, Turn, Which};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Page};
use gbrain_records::store::Error;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn brain(name: &str) -> (Folder, Brain) {
    let dir = std::env::temp_dir().join(format!("gbrain-embed-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let brain = Brain::create(&dir, &[("m".into(), 2)].into()).unwrap();
    (Folder(dir), brain)
}

fn page(slug: &str, passages: &[&str], frontmatter: Value) -> Change {
    Change::PutPage {
        page: Page {
            source: "s".into(),
            slug: slug.into(),
            kind: "note".into(),
            title: slug.into(),
            revision: passages.concat(),
            content_hash: passages.concat(),
            frontmatter,
            ..Page::default()
        },
        body: Body { truth: passages.join("\n\n"), ..Body::default() },
        chunks: passages.iter().map(|t| Chunk { text: (*t).into(), ..Chunk::default() }).collect(),
        links: vec![],
        entries: vec![],
        expected_revision: None,
        at: "2026-01-01T00:00:00Z".into(),
    }
}

fn save(brain: &Brain, slug: &str, passages: &[&str]) {
    brain.save(&page(slug, passages, json!({})), &Embeddings::new()).unwrap();
}

fn next<'a>(brain: &'a Brain, turn: &mut Option<Turn<'a>>) -> Vec<Passage> {
    brain.unembedded("m", 100, &HashSet::new(), turn).unwrap().unwrap()
}

/// A model that knows two directions.
fn made(passages: &[Passage]) -> Vec<Made> {
    let vector = |text: &str| if text.contains("boat") { vec![1.0, 0.1] } else { vec![0.1, 1.0] };
    passages.iter().map(|p| Made { which: p.which, vector: vector(&p.text) }).collect()
}

fn texts(passages: &[Passage]) -> Vec<&str> {
    passages.iter().map(|p| p.text.as_str()).collect()
}

/// The page and the passage that lie nearest to the boats, by meaning alone.
fn nearest(brain: &Brain) -> Vec<String> {
    let ask: Ask = serde_json::from_value(json!({ "text": "sailing", "mode": "vector", "limit": 1, "column": "m", "vector": [1.0, 0.1] })).unwrap();
    brain.search().query(&Caller::local(), &ask).unwrap().results.into_iter().map(|r| r.citation.slug).collect()
}

#[test]
fn a_saved_page_is_embedded_once_and_an_edit_only_where_it_changed() {
    let (dir, brain) = brain("once");
    save(&brain, "boats", &["a boat", "an oar"]);
    save(&brain, "tea", &["a kettle"]);
    assert_eq!(brain.left("m").unwrap(), Left { passages: 3, bytes: 20 });
    let mut turn = None;
    let found = next(&brain, &mut turn);
    assert_eq!(texts(&found), ["a boat", "an oar", "a kettle"]);
    assert_eq!(found[2].page, "s/tea");
    assert_eq!(brain.embedded("m", &made(&found)).unwrap(), 3);
    assert_eq!(nearest(&brain), ["boats"]);
    assert_eq!(brain.waiting().unwrap().unfinished, 0);
    assert!(next(&brain, &mut turn).is_empty() && turn.is_none());
    assert_eq!(brain.left("m").unwrap(), Left::default());

    save(&brain, "boats", &["a boat", "a red sail"]);
    assert_eq!(texts(&next(&brain, &mut turn)), ["a red sail"]);
    // The one that stayed was taken over, and is there after a restart. The other is still found missing then.
    brain.flush().unwrap();
    drop(turn);
    drop(brain);
    let brain = Brain::open(&dir.0).unwrap();
    let mut turn = None;
    let found = next(&brain, &mut turn);
    assert_eq!(texts(&found), ["a red sail"]);
    brain.embedded("m", &made(&found)).unwrap();
    assert_eq!(brain.waiting().unwrap().unfinished, 0);
}

#[test]
fn what_a_model_made_of_an_older_text_is_not_taken() {
    let (_dir, brain) = brain("race");
    for slug in ["edited", "purged", "deleted", "kept"] {
        save(&brain, slug, &["a boat"]);
    }
    let mut turn = None;
    let found = next(&brain, &mut turn);
    save(&brain, "edited", &["a kettle"]);
    brain.purge("s", "purged").unwrap();
    brain.save(&Change::DeletePage { source: "s".into(), slug: "deleted".into(), at: "2026-01-02T00:00:00Z".into() }, &Embeddings::new()).unwrap();
    let kept = brain.embedded("m", &made(&found)).unwrap();
    assert!(kept <= 2, "{kept}");
    assert_eq!(nearest(&brain), ["kept"]);
    assert_eq!(texts(&next(&brain, &mut turn)), ["a kettle"]);
}

#[test]
fn pages_that_are_not_for_a_model_never_reach_one() {
    let (_dir, brain) = brain("skip");
    brain.save(&page("never", &["a boat"], json!({ "embed_skip": true })), &Embeddings::new()).unwrap();
    save(&brain, "empty", &[]);
    save(&brain, "yes", &["a boat"]);
    let mut turn = None;
    let found = next(&brain, &mut turn);
    assert_eq!(found.len(), 1);
    // Marked meanwhile: it isn't taken either.
    brain.save(&page("yes", &["a boat"], json!({ "embed_skip": true })), &Embeddings::new()).unwrap();
    assert_eq!(brain.embedded("m", &made(&found)).unwrap(), 0);
    assert!(next(&brain, &mut turn).is_empty());
    assert_eq!(brain.left("m").unwrap(), Left::default());
}

#[test]
fn only_one_has_the_turn_and_a_passage_can_be_left_out() {
    let (_dir, brain) = brain("turn");
    save(&brain, "a", &["one", "two", "three"]);
    let (mut mine, mut yours) = (None, None);
    let first = brain.unembedded("m", 2, &HashSet::new(), &mut mine).unwrap().unwrap();
    assert_eq!(texts(&first), ["one", "two"]);
    assert_eq!(brain.unembedded("m", 2, &HashSet::new(), &mut yours).unwrap(), None);
    let skip: HashSet<Which> = first.iter().map(|p| p.which).collect();
    let rest = brain.unembedded("m", 2, &skip, &mut mine).unwrap().unwrap();
    assert_eq!(texts(&rest), ["three"]);
    brain.embedded("m", &made(&rest)).unwrap();
    // Nothing else is left for him, so the next one may try.
    assert_eq!(brain.unembedded("m", 2, &skip, &mut mine).unwrap(), Some(vec![]));
    assert_eq!(texts(&brain.unembedded("m", 9, &HashSet::new(), &mut yours).unwrap().unwrap()), ["one", "two"]);
}

#[test]
fn an_unknown_column_is_refused_by_name_and_a_wrong_length_changes_nothing() {
    let (_dir, brain) = brain("column");
    save(&brain, "a", &["one"]);
    let Err(Error::Refused(why)) = brain.left("other_1024") else { panic!("it answered") };
    assert!(why.starts_with("no_such_column") && why.contains("other_1024") && why.ends_with(": m"), "{why}");
    let mut turn = None;
    let found = next(&brain, &mut turn);
    assert!(brain.embedded("m", &[Made { which: found[0].which, vector: vec![1.0; 3] }]).is_err());
    assert_eq!(texts(&next(&brain, &mut turn)), ["one"]);
    let unknown = Which { page: 999, text_lsn: 1, number: 0 };
    assert_eq!(brain.embedded("m", &[Made { which: unknown, vector: vec![1.0, 0.0] }]).unwrap(), 0);
}

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn over_the_socket_a_turn_ends_with_its_connection() {
    let (dir, brain) = brain("socket");
    save(&brain, "a", &["a boat"]);
    brain.flush().unwrap();
    drop(brain);
    let mut child = Command::new(env!("CARGO_BIN_EXE_gbrain-engine")).arg("serve").arg(&dir.0).stdout(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    let _running = Running(child);
    let connect = || BufReader::new(UnixStream::connect(dir.0.join("engine.sock")).unwrap());
    let ask = |on: &mut BufReader<UnixStream>, request: Value| {
        on.get_mut().write_all(format!("{request}\n").as_bytes()).unwrap();
        let mut line = String::new();
        on.read_line(&mut line).unwrap();
        serde_json::from_str::<Value>(&line).unwrap()
    };
    let missing = json!({ "op": "unembedded", "column": "m", "most": 5 });
    let (mut one, mut two) = (connect(), connect());
    let found = ask(&mut one, missing.clone());
    assert_eq!(found["passages"][0]["text"], "a boat", "{found}");
    assert_eq!(ask(&mut two, missing.clone()), json!({ "busy": true }));
    assert_eq!(ask(&mut two, json!({ "op": "left", "column": "m" })), json!({ "left": { "passages": 1, "bytes": 6 } }));
    drop(one);
    let mut again = ask(&mut two, missing.clone());
    for _ in 0..100 {
        if again["busy"] != true {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
        again = ask(&mut two, missing.clone());
    }
    assert_eq!(again, found);
    let made = json!({ "op": "embedded", "column": "m", "made": [{ "which": again["passages"][0]["which"], "vector": [1.0, 0.1] }] });
    assert_eq!(ask(&mut two, made), json!({ "taken": 1 }));
    assert_eq!(ask(&mut two, missing), json!({ "passages": [] }));
}
