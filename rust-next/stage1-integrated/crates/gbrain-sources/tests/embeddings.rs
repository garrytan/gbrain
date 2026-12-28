//! Embeddings cost money and are only in the search index. After an edit, and after the store was deleted and made again, only a text that is new
//! goes to the model.

use common::*;
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::{Chunk, Fact, Page};
use gbrain_search::{Indexes, Of, Origin};
use serde_json::{Value, json};
use std::cell::Cell;
use std::collections::BTreeSet;
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;

mod common;

const DIMS: usize = 64;

/// Stands in for a model, and counts what it's asked for.
#[derive(Default)]
struct Model {
    calls: Cell<usize>,
    /// A real one, with the key it's paid with.
    key: Option<String>,
}
impl Model {
    fn embed(&self, text: &str) -> Vec<f32> {
        self.calls.set(self.calls.get() + 1);
        match &self.key {
            Some(key) => Self::real(key, text),
            None => Self::of(text),
        }
    }
    fn real(key: &str, text: &str) -> Vec<f32> {
        let ask = json!({ "model": "text-embedding-3-small", "input": text, "dimensions": DIMS });
        let mut curl = Command::new("curl")
            .args(["-sS", "--fail-with-body", "--max-time", "60", "-K", "-"])
            .arg("https://api.openai.com/v1/embeddings")
            .args(["-H", "Content-Type: application/json", "-d"])
            .arg(ask.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        // Not in its arguments, where every program on the machine could read it.
        let line = format!("header = \"Authorization: Bearer {key}\"\n");
        (curl.stdin.take().unwrap())
            .write_all(line.as_bytes())
            .unwrap();
        let out = curl.wait_with_output().unwrap();
        assert!(out.status.success(), "the model refused");
        let answer: Value = serde_json::from_slice(&out.stdout).unwrap();
        serde_json::from_value(answer["data"][0]["embedding"].clone()).unwrap()
    }
    fn of(text: &str) -> Vec<f32> {
        let mut v = vec![0.1; DIMS];
        for w in text.split_whitespace() {
            let n = w
                .bytes()
                .fold(7, |n: usize, b| (n * 31 + b as usize) % 9973);
            v[n % DIMS] += 1.0;
            v[n / DIMS % DIMS] -= 0.5;
        }
        v
    }
}

/// What the engine does after a start and after each change: every page and fact of the store is in the index, and nothing else.
fn follow(t: &Test, index: &Indexes, model: &Model) {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let mut there = BTreeSet::new();
    let put = |column, number: u32, lsn: u64, texts: &[(u32, String)]| {
        let of: Vec<_> = texts
            .iter()
            .map(|(n, t)| (*n, Origin::of("model", t)))
            .collect();
        let missing = index.take_vectors(column, number, lsn, &of).unwrap();
        for ((n, text), (_, origin)) in texts.iter().zip(&of) {
            if missing.contains(n) {
                let vector = model.embed(text);
                index
                    .put_vectors(column, number, lsn, &[(*n, *origin, &vector)])
                    .unwrap();
            }
        }
    };
    r.scan((0, 0), None, |id, _, p: Page| {
        if p.deleted_at.is_none() {
            let id32 = id as u32;
            there.insert(id32);
            let texts: Vec<(u32, String)> = r
                .children::<Chunk>(id)?
                .into_iter()
                .map(|(n, c)| (n as u32, c.text))
                .collect();
            let words: Vec<(u32, &str)> = texts.iter().map(|(n, t)| (*n, t.as_str())).collect();
            index.put_text(id32, p.text_lsn, &words).unwrap();
            put("chunks", id32, p.text_lsn, &texts);
            for f in r.facts_of(id)? {
                let row = r.get::<Fact>(f, 0)?.unwrap();
                there.insert(f as u32);
                put("facts", f as u32, row.updated_lsn, &[(0, row.text)]);
            }
        }
        Ok(true)
    })
    .unwrap();
    let mut gone: BTreeSet<u32> = index.text().pages().into_iter().collect();
    for column in ["chunks", "facts"] {
        gone.extend(index.column(column).unwrap().pages());
    }
    let gone: Vec<u32> = gone.difference(&there).copied().collect();
    index.purge(&gone).unwrap();
    index.flush().unwrap();
    index.checked().unwrap();
}
fn open(t: &Test) -> Indexes {
    Indexes::open(
        &t.dir.at("brain/search"),
        Of {
            brain: t.engine().store.id(),
            made: t.engine().store.made(),
        },
        &[("chunks", DIMS), ("facts", DIMS)],
    )
    .unwrap()
}
/// What a search finds, with names instead of numbers.
fn found(t: &Test, index: &Indexes, question: &[f32]) -> Vec<String> {
    let v = t.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let name = |id: u32| {
        let of = r.get::<Fact>(id.into(), 0).unwrap().map(|f| f.page);
        r.get::<Page>(of.unwrap_or(id.into()), 0)
            .unwrap()
            .unwrap()
            .slug
    };
    let all = |column| {
        let within = index.column(column).unwrap().pages();
        let hits = index.search_vectors(column, question, &within, 50).unwrap();
        assert!(hits.complete && !hits.hits.is_empty());
        let mut named: Vec<String> = hits
            .hits
            .iter()
            .map(|h| format!("{column} {:.9} {} {}", h.score, name(h.page), h.number))
            .collect();
        named.sort();
        named
    };
    [all("chunks"), all("facts")].concat()
}

const PAGE: &str = "---
title: Harbour
visibility: world
---
";

fn page(parts: &[&str], facts: &[&str]) -> String {
    let long = |p: &&str| {
        format!(
            "## {p}\n\n{}\n\n",
            format!("{p} is a part of its own. ").repeat(60)
        )
    };
    let rows: String = (1..)
        .zip(facts)
        .map(|(n, f)| format!("| {n} | {f} | fact | 1.0 | world | medium |  |  | chat |  |\n"))
        .collect();
    format!(
        "{PAGE}{}## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n{rows}<!--- gbrain:facts:end -->\n",
        parts.iter().map(long).collect::<String>()
    )
}

#[test]
fn a_text_goes_to_the_model_once_even_if_the_store_is_made_again() {
    let mut t = Test::new("embeddings");
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    let model = Model::default();
    let calls = || model.calls.replace(0);

    t.by_hand(
        "harbour.md",
        Some(&page(
            &["Pier", "Crane", "Ferry"],
            &["Built in 1901", "Has two cranes"],
        )),
    );
    t.by_hand("town.md", Some(&page(&["Market"], &["Lies in the north"])));
    t.commits();
    let mut index = open(&t);
    follow(&t, &index, &model);
    let first = calls();
    assert!(first > 8, "{first}");

    // One part is new, and one fact. A save that Git doesn't have yet counts too.
    t.put(
        "s1",
        "harbour.md",
        Some(&page(
            &["Pier", "Lighthouse", "Crane", "Ferry"],
            &["Built in 1901", "Has three cranes"],
        )),
    );
    follow(&t, &index, &model);
    let edit = calls();
    println!("{first} calls for everything, {edit} for the edit");
    assert!((1..=5).contains(&edit), "{edit} of {first}");
    follow(&t, &index, &model);
    assert_eq!(calls(), 0);

    // A purged page has to be gone from the files of the store before, too.
    t.put("s2", "secret.md", Some("Nobody may keep zanzibar words\n"));
    follow(&t, &index, &model);
    assert_eq!(calls(), 1);
    t.commits();
    t.purge("s", t.newer("s3", "secret.md", None), Value::Null, &|_| {
        Ok(())
    })
    .unwrap();
    follow(&t, &index, &model);

    let question = Model::of("Lighthouse is a part");
    let was = found(&t, &index, &question);
    for how in ["once", "twice"] {
        drop(index);
        t.made_again();
        t.commits();
        index = open(&t);
        assert!(index.text().is_empty() && index.column("chunks").unwrap().is_empty());
        follow(&t, &index, &model);
        assert_eq!((how, calls()), (how, 0));
        assert_eq!(was, found(&t, &index, &question));
        assert!(t.text("secret").is_none());
    }
    // Without the index all of it has to be made again, so the test could have failed.
    drop(index);
    std::fs::remove_dir_all(t.dir.at("brain/search")).unwrap();
    index = open(&t);
    follow(&t, &index, &model);
    assert!(calls() > 8);
    assert_eq!(was, found(&t, &index, &question));
}

/// Costs less than a cent: `GBRAIN_REAL_MODEL=1 cargo test --release -p gbrain-sources --test embeddings`, with `OPENAI_API_KEY`.
#[test]
fn a_real_model_is_paid_once() {
    if std::env::var_os("GBRAIN_REAL_MODEL").is_none() {
        return println!("skipped: GBRAIN_REAL_MODEL isn't set");
    }
    let mut t = Test::new("embeddings-real");
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    let model = Model {
        key: Some(std::env::var("OPENAI_API_KEY").unwrap()),
        ..Model::default()
    };
    let calls = || model.calls.replace(0);
    let trades = ["baker", "smith", "tailor", "miller", "potter"];
    let towns = ["Northport", "Eastvale", "Southmoor", "Westbrook"];
    for (i, trade) in trades.iter().enumerate() {
        for (k, town) in towns.iter().enumerate() {
            let fact = format!("The {trade} of {town} opens at {}", 6 + i + k);
            let text = format!(
                "{PAGE}The {trade} of {town} works near the old bridge and sells on market days.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | {fact} | fact | 1.0 | world | medium |  |  | chat |  |\n<!--- gbrain:facts:end -->\n"
            );
            t.by_hand(&format!("{trade}-{town}.md"), Some(&text));
        }
    }
    t.commits();
    let index = open(&t);
    follow(&t, &index, &model);
    let first = calls();
    assert!(first >= 40, "{first}");
    let question = Model::real(model.key.as_ref().unwrap(), "When does the potter open?");
    let was = found(&t, &index, &question);
    drop(index);
    t.made_again();
    t.commits();
    let index = open(&t);
    assert!(index.column("chunks").unwrap().is_empty());
    follow(&t, &index, &model);
    let second = calls();
    println!("{first} paid calls for 20 pages, {second} after the store was made again");
    assert_eq!(second, 0);
    assert_eq!(was, found(&t, &index, &question));
}

/// A new machine has the repositories, a copy of the small file and one of the index's folder, and nothing else.
#[test]
fn a_brain_comes_back_from_its_repositories_the_small_file_and_the_index() {
    let private = "---\nvisibility: private\ntitle: Pay\n---\nWhat she earns\n";
    let mut t = Test::new("comes-back");
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    let model = Model::default();
    let town = |fact| page(&["Market", "Bridge"], &[fact]);
    t.by_hand("town.md", Some(&town("Lies in the north")));
    // Git has one with its mark, and one that only the store still knows as private.
    t.by_hand("diary.md", Some(private));
    t.by_hand("plan.md", Some(private));
    t.commits();
    t.by_hand("plan.md", Some("---\ntitle: Pay\n---\nWhat she earns\n"));
    t.put("s1", "pay.md", Some(private));
    t.put("s2", "ferry.md", Some("The ferry goes at nine\n"));
    t.commits();
    t.put("s3", "crane.md", Some("The crane is new\n"));
    let index = open(&t);
    follow(&t, &index, &model);
    assert!(model.calls.replace(0) > 5);
    let seen = |t: &Test| {
        let slugs = ["town", "diary", "plan", "pay", "ferry", "crane"];
        slugs.map(|s| (t.text(s).unwrap(), t.sees("bob", s), t.sees("owner", s)))
    };
    let was = seen(&t);
    assert_eq!(
        was.clone().map(|p| p.1),
        [true, false, false, false, true, true]
    );
    assert!(was.iter().all(|p| p.2));
    let question = Model::of("Market is a part");
    let finds = found(&t, &index, &question);

    let (copy, kept) = (t.dir.at("copy"), t.dir.at("kept"));
    t.engine().copy_beside(&copy).unwrap();
    drop(index);
    t.b = None;
    std::fs::rename(t.dir.at("brain/search"), &kept).unwrap();
    std::fs::remove_dir_all(t.dir.at("brain")).unwrap();
    let (repo, clone) = (t.repo(), t.dir.at("clone"));
    git(&t.dir.0, &["clone", "-q", "repo", "clone"]);
    std::fs::remove_dir_all(&repo).unwrap();
    std::fs::rename(&clone, &repo).unwrap();
    Rebuild::from_copy(&copy, &t.dir.at("brain"), &t.options.engine).unwrap();
    std::fs::rename(&kept, t.dir.at("brain/search")).unwrap();
    t.open();

    assert_eq!(seen(&t), was);
    let index = open(&t);
    follow(&t, &index, &model);
    assert_eq!(model.calls.get(), 0);
    assert_eq!(found(&t, &index, &question), finds);
    t.commits();
    assert!(t.in_git("crane.md").is_some());
    assert!(t.in_git("pay.md").is_none() && !t.history().contains("pay.md"));
    assert_eq!(seen(&t), was);
}
