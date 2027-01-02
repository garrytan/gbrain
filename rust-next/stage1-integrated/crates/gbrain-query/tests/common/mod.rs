#![allow(dead_code)]

use gbrain_query::{Answer, Ask, Mode, Search};
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_search::{Indexes, Of, Origin};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

pub const DIMS: usize = 8;

/// A made-up brain in its own folder, on the real store and the real indexes.
pub struct Brain {
    pub engine: Engine,
    pub indexes: Indexes,
    dir: PathBuf,
    /// Folders whose pages are all private.
    hidden: Mutex<Vec<String>>,
}

impl Drop for Brain {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub struct New<'a> {
    pub source: &'a str,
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
            source: "s",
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
    /// In another source than "s".
    pub fn source(mut self, source: &'a str) -> Self {
        self.source = source;
        self
    }
    /// For alice alone, whose brain it is.
    pub fn private(self) -> Self {
        self.field("visibility", json!("private"))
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
        // In memory where there is such a place, so that saves are fast enough to meet a search halfway.
        let shared = PathBuf::from("/dev/shm");
        let base = if shared.is_dir() { shared } else { std::env::temp_dir() };
        let dir = base.join(format!(
            "gbrain-query-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let engine = Engine::open(&dir, 16 << 20).unwrap();
        let of = Of {
            brain: engine.store.id(),
            made: engine.store.made(),
        };
        let indexes = Indexes::open(&dir.join("search"), of, &[("chunks", DIMS)]).unwrap();
        indexes.checked().unwrap();
        let b = Self {
            engine,
            indexes,
            dir,
            hidden: Mutex::default(),
        };
        b.commit(Change::PutSettings(Settings { owner: "alice".into() }));
        b.commit(Change::PutSource(Source { id: "s".into(), ..Source::default() }));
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

    /// A page saved again without the mark is one for everybody. The indexes aren't told.
    pub fn save(&self, new: &New) -> u32 {
        let text = new.chunks.join("\n\n");
        let mut fields = new.fields.clone();
        if self.hidden.lock().unwrap().iter().any(|h| new.slug.starts_with(h)) {
            fields["visibility"] = json!("private");
        }
        let private = !fields["visibility"].is_null();
        let done = self.commit(Change::PutPage {
            page: Page {
                source: new.source.into(),
                slug: new.slug.into(),
                kind: new.kind.into(),
                title: new.title.into(),
                content_hash: format!("hash of {text}"),
                revision: format!("revision of {text}"),
                frontmatter: fields,
                ..Page::default()
            },
            body: Body {
                truth: text,
                ..Body::default()
            },
            chunks: new
                .chunks
                .iter()
                .map(|c| Chunk {
                    text: (*c).into(),
                    source: "compiled_truth".into(),
                    ..Chunk::default()
                })
                .collect(),
            links: vec![],
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01".into(),
        });
        let page = done["page"].as_u64().unwrap();
        if !private && self.page(page as u32).is_private() {
            self.commit(Change::LiftPrivate { number: page });
        }
        page as u32
    }

    pub fn index(&self, page: u32, new: &New) {
        let text_lsn = self.page(page).text_lsn;
        let text = gbrain_query::brain::indexed(new.title, new.chunks.iter().copied());
        let text: Vec<(u32, &str)> = text.iter().map(|(n, t)| (*n, t.as_str())).collect();
        self.indexes.put_text(page, text_lsn, &text).unwrap();
        let vectors: Vec<(u32, Origin, &[f32])> = (0..)
            .zip(&new.vectors)
            .map(|(n, v)| (n, Origin([0; 8]), v.as_slice()))
            .collect();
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

    /// Makes every page in a folder private, also those that come later.
    pub fn hide(&self, folder: &str) {
        self.hidden.lock().unwrap().push(folder.into());
        let mut there = Vec::new();
        let now = self.engine.store.snapshot().unwrap();
        now.unchecked().scan::<Page>((0, 0), None, |_, _, p| {
            if p.deleted_at.is_none() && p.slug.starts_with(folder) {
                there.push(p.slug);
            }
            Ok(true)
        }).unwrap();
        drop(now);
        there.iter().for_each(|slug| self.set(slug, "visibility", json!("private")));
    }

    /// Gives a member these sources and no others.
    pub fn grant(&self, id: &str, sources: &[&str]) {
        let sources = Some(sources.iter().map(|s| (*s).into()).collect());
        self.commit(Change::PutMember(Member { id: id.into(), sources, ..Member::default() }));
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
        "nobody" => Caller { sources: Some(["s".into()].into()), ..Caller::default() },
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
