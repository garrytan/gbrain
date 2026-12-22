#![allow(dead_code)]

use gbrain_query::{Answer, Ask, Mode, Search, TITLE};
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_search::Indexes;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

pub const DIMS: usize = 8;

/// A made-up brain in its own folder, on the real store and the real indexes.
pub struct Brain {
    pub engine: Engine,
    pub indexes: Indexes,
    dir: PathBuf,
}

impl Drop for Brain {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub struct New<'a> {
    pub slug: &'a str,
    pub kind: &'a str,
    pub title: &'a str,
    pub chunks: &'a [&'a str],
    /// One for each chunk, or none.
    pub vectors: Vec<Vec<f32>>,
    pub fields: serde_json::Value,
}

impl<'a> New<'a> {
    pub fn page(slug: &'a str, title: &'a str, chunks: &'a [&'a str]) -> Self {
        Self {
            slug,
            kind: "note",
            title,
            chunks,
            vectors: Vec::new(),
            fields: json!({}),
        }
    }
    pub fn near(mut self, vectors: &[Vec<f32>]) -> Self {
        self.vectors = vectors.to_vec();
        self
    }
    pub fn readers(mut self, readers: &[&str]) -> Self {
        self.fields["readable_by"] = json!(readers);
        self
    }
    pub fn field(mut self, name: &str, value: serde_json::Value) -> Self {
        self.fields[name] = value;
        self
    }
}

/// A direction that is `share` of the first axis and the rest of another.
pub fn toward(share: f32, axis: usize) -> Vec<f32> {
    let mut v = vec![0.0; DIMS];
    v[0] = share;
    v[axis] = (1.0 - share * share).sqrt();
    v
}

impl Brain {
    pub fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "gbrain-query-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let engine = Engine::open(&dir, 16 << 20).unwrap();
        let indexes =
            Indexes::open(&dir.join("search"), engine.store.id(), &[("chunks", DIMS)]).unwrap();
        indexes.checked();
        let b = Self {
            engine,
            indexes,
            dir,
        };
        for id in ["alice", "bob"] {
            b.commit(Change::PutMember(Member {
                id: id.into(),
                ..Member::default()
            }));
        }
        b
    }

    pub fn commit(&self, change: Change) -> serde_json::Value {
        self.engine.commit(&change, None).unwrap()
    }

    /// Saves without telling the indexes.
    pub fn save(&self, new: &New) -> u32 {
        let text = new.chunks.join("\n\n");
        let done = self.commit(Change::PutPage {
            page: Page {
                source: "s".into(),
                slug: new.slug.into(),
                kind: new.kind.into(),
                title: new.title.into(),
                content_hash: format!("hash of {text}"),
                revision: format!("revision of {text}"),
                frontmatter: new.fields.clone(),
                ..Page::default()
            },
            body: Body {
                truth: text,
                timeline: String::new(),
            },
            chunks: new
                .chunks
                .iter()
                .map(|c| Chunk {
                    text: (*c).into(),
                    source: "compiled_truth".into(),
                })
                .collect(),
            links: vec![],
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01".into(),
        });
        done["page"].as_u64().unwrap() as u32
    }

    pub fn index(&self, page: u32, new: &New) {
        let text_lsn = self.page(page).text_lsn;
        let mut text: Vec<(u32, &str)> = (0..).zip(new.chunks.iter().copied()).collect();
        text.push((TITLE, new.title));
        self.indexes.put_text(page, text_lsn, &text);
        let vectors: Vec<(u32, &[f32])> =
            (0..).zip(new.vectors.iter().map(Vec::as_slice)).collect();
        if !vectors.is_empty() {
            self.indexes
                .put_vectors("chunks", page, text_lsn, &vectors)
                .unwrap();
        }
    }

    pub fn put(&self, new: New) -> u32 {
        let page = self.save(&new);
        self.index(page, &new);
        page
    }

    pub fn page(&self, page: u32) -> Page {
        self.engine
            .store
            .snapshot()
            .unwrap()
            .unchecked()
            .get::<Page>(u64::from(page), 0)
            .unwrap()
            .unwrap()
    }

    pub fn rule(&self, prefix: &str, readers: &[&str]) {
        self.commit(Change::PutRule(Rule {
            id: prefix.trim_end_matches('/').into(),
            source: "s".into(),
            prefix: prefix.into(),
            readable_by: readers.iter().map(|r| (*r).into()).collect(),
            raw_only: false,
        }));
    }

    pub fn set(&self, slug: &str, name: &str, value: serde_json::Value) {
        self.commit(Change::SetFields {
            source: "s".into(),
            slug: slug.into(),
            fields: [(name.to_owned(), value)].into_iter().collect(),
        });
    }

    pub fn search(&self) -> Search<'_> {
        Search::new(&self.engine.store, &self.indexes)
    }

    pub fn ask(&self, who: &str, text: &str, mode: Mode) -> Answer {
        self.search().query(&caller(who), &ask(text, mode)).unwrap()
    }
}

pub fn caller(who: &str) -> Caller {
    match who {
        "local" => Caller::local(),
        "nobody" => Caller::default(),
        _ => Caller::member(who),
    }
}

/// The question's embedding is the first axis.
pub fn ask(text: &str, mode: Mode) -> Ask {
    Ask {
        text: text.into(),
        vector: Some(toward(1.0, 1)),
        column: "chunks".into(),
        mode,
        limit: 10,
        ..Ask::default()
    }
}

pub fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}
