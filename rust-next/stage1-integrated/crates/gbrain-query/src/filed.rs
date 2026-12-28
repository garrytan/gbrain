//! The files of a copied brain. Each source gets a Git repository of its own in the copy's folder, and private pages wait beside it as they always do.
//! A page that no file can hold as it is stays without one, and says why.

use gbrain_git::{Base, Bytes, File, New, Save, hash, is_plain};
use gbrain_records::files::{Pages, Text};
use gbrain_records::load::{COPIED_AT, write_beside};
use gbrain_records::rows::{Body, Page, Saving};
use gbrain_records::store::{Error, Result, Store};
use gbrain_records::trust::lower;
use gbrain_sources::{Place, Push, itself};
use redb::Durability;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The repositories, by the names of their sources.
pub(crate) const FILES: &str = "files";
/// What the files will say, until all pages are in.
const WAITING: &str = "copying";
const BRANCH: &str = "main";
const WHY: &str = "Copy the pages from another brain";
const PAGES_AT_ONCE: usize = 1000;

pub(crate) fn git(e: gbrain_git::Error) -> Error {
    Error::Storage(e.to_string())
}

/// What the fields say, but for those that a file has a place of its own for.
fn plain(fields: &Value) -> BTreeMap<&String, &Value> {
    let all = fields.as_object().into_iter().flatten();
    all.filter(|(k, _)| !["type", "title", "tags", "slug", "trust_tier"].contains(&k.as_str()))
        .collect()
}

/// Whether all words of what everybody who reads the page gets are in the file, in their order. A file also has the table of open takes.
fn has_all(said: &Body, body: &Body, is_whole: bool) -> bool {
    let whole = (body.truth.clone(), body.timeline.clone());
    let (truth, timeline) = match &body.open {
        Some(open) if !is_whole => open,
        _ => &whole,
    };
    let mut there = (said.truth.split_whitespace()).chain(said.timeline.split_whitespace());
    let mut all = truth.split_whitespace().chain(timeline.split_whitespace());
    all.all(|w| there.any(|t| t == w))
}

/// A page's file, or why it has none. `whole_source`: everything in its source is for one person alone, and so is the repository.
pub(crate) fn file_of(
    page: &Page,
    body: &Body,
    text: Option<&str>,
    whole_source: bool,
) -> std::result::Result<(String, Text), String> {
    let path = format!("{}.md", page.slug);
    let parts: Vec<&str> = path.split('/').collect();
    let (_, folders) = parts.split_last().unwrap_or((&"", &[]));
    let pages = gbrain_pages::Files;
    if !is_plain(&path)
        || pages.slug(&path).as_deref() != Some(&*page.slug)
        || parts.iter().any(|p| p.len() > 255)
        || folders.iter().any(|p| p.ends_with(".md"))
    {
        return Err("its name can't be the name of a file".into());
    }
    let Some(text) = text else {
        return Err("it came without a file".into());
    };
    let read = pages.read(&page.source, &path, text.as_bytes());
    let Some(said) = read.map_err(|why| format!("its file can't be read: {why}"))? else {
        return Err("its file wouldn't be a page".into());
    };
    let there = &said.content.page;
    if there.is_private() != page.is_private() {
        return Err("its file doesn't say who may read it".into());
    }
    if !page.is_private() && !whole_source && !said.private.is_empty() {
        return Err("its file would have private facts".into());
    }
    if !page.trust.is_empty() && lower(&page.trust, &there.trust) != there.trust {
        return Err("its file would be trusted more than the page".into());
    }
    if !has_all(&said.content.body, body, page.is_private() || whole_source) {
        return Err("its file wouldn't have all of its text".into());
    }
    if plain(&there.frontmatter) != plain(&page.frontmatter) {
        return Err("its fields can't be written as they are".into());
    }
    Ok((path, said))
}

/// One page's file while the copy is made.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Staged {
    pub id: u64,
    pub source: String,
    pub path: String,
    /// It's a private page, so Git never gets it.
    pub stays_out: bool,
    pub text: String,
}

fn staged_in(dir: &Path) -> Result<Vec<(u64, PathBuf)>> {
    let mut all = Vec::new();
    let there = match std::fs::read_dir(dir.join(WAITING)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(all),
        there => there?,
    };
    for f in there {
        let path = f?.path();
        let first = path.file_stem().and_then(|n| n.to_str()?.parse().ok());
        if let Some(first) = first {
            all.push((first, path));
        }
    }
    all.sort();
    Ok(all)
}
/// On disk before the store has these pages.
pub(crate) fn stage(dir: &Path, all: &[Staged]) -> Result<()> {
    let Some(first) = all.first() else {
        return Ok(());
    };
    let folder = dir.join(WAITING);
    std::fs::create_dir_all(&folder)?;
    let at = folder.join(format!("{}.jsonl", first.id));
    let mut to = BufWriter::new(std::fs::File::create(&at)?);
    for one in all {
        serde_json::to_writer(&mut to, one)?;
        to.write_all(b"\n")?;
    }
    let file = to
        .into_inner()
        .map_err(std::io::IntoInnerError::into_error)?;
    file.sync_all()?;
    std::fs::File::open(&folder)?.sync_all()?;
    Ok(std::fs::File::open(dir)?.sync_all()?)
}
/// Those of pages that the store hasn't got come again.
pub(crate) fn forget_after(dir: &Path, last: u64) -> Result<()> {
    for (first, at) in staged_in(dir)? {
        if first > last {
            std::fs::remove_file(at)?;
        }
    }
    Ok(())
}
pub(crate) fn is_waiting(dir: &Path) -> bool {
    dir.join(WAITING).exists()
}
pub(crate) fn forget(dir: &Path) -> Result<()> {
    match std::fs::remove_dir_all(dir.join(WAITING)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// The save that keeps a private page beside Git.
fn beside(one: Staged, at: u64) -> Saving {
    let save = Save {
        id: format!("copied-{}", one.id),
        files: vec![File {
            path: one.path.clone(),
            bytes: Some(Bytes(one.text.into_bytes())),
            base: Base::Nothing,
            from: None,
        }],
        who: itself(),
        with: String::new(),
        why: WHY.into(),
        at,
        settles: Vec::new(),
        asked: String::new(),
    };
    Saving {
        private: vec![one.path],
        ..Saving::new(&one.source, save)
    }
}

/// After all rows are in: makes the repositories and all that is beside them, from the start if it was stopped. Gives where the files are.
pub(crate) fn finish(dir: &Path, store: &Store) -> Result<Vec<Place>> {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let access = store.newest().access.clone();
    let mut repos = BTreeMap::new();
    for s in &access.sources {
        let root = dir.join(FILES).join(&s.id);
        let new = New::begin(&root, BRANCH, &itself(), WHY, at).map_err(git)?;
        repos.insert(s.id.clone(), new);
    }
    let mut kept_out: Vec<Saving> = Vec::new();
    for (_, from) in staged_in(dir)? {
        let mut lines = BufReader::new(std::fs::File::open(from)?).lines();
        loop {
            let some: Vec<_> = lines.by_ref().take(PAGES_AT_ONCE).collect();
            if some.is_empty() {
                break;
            }
            let mut said = Vec::new();
            for line in some {
                let one: Staged = serde_json::from_str(&line?)?;
                let read = gbrain_pages::Files.read(&one.source, &one.path, one.text.as_bytes());
                let Some(text) = read.map_err(Error::Refused)? else {
                    return Err(Error::Storage(format!("{} is no page any more", one.path)));
                };
                let mut waits = 0;
                let id = one.id;
                if one.stays_out {
                    kept_out.push(beside(one, at));
                    waits = COPIED_AT + kept_out.len() as u64;
                } else {
                    let repo = repos.get_mut(&one.source).ok_or_else(|| {
                        Error::Refused(format!("source_not_found: {} has pages", one.source))
                    })?;
                    repo.put(&one.path, one.text.as_bytes()).map_err(git)?;
                }
                said.push((id, text.content, waits));
            }
            store.write(Durability::None, |w| {
                let mut all = said.iter();
                all.try_for_each(|(id, text, waits)| w.load_file(*id, text, *waits))
            })?;
        }
    }
    let (mut commits, mut places) = (Vec::new(), Vec::new());
    for (source, new) in repos {
        places.push(Place {
            source: source.clone(),
            root: Path::new(FILES).join(&source),
            branch: BRANCH.into(),
            push: Push::Never,
        });
        commits.push((source, new.end().map_err(git)?));
    }
    gbrain_git::to_disk();
    store.write(Durability::Immediate, |w| w.load_commits(&commits))?;
    write_beside(store, dir, at, kept_out)?;
    Ok(places)
}

/// What the files of a copy have to be, against what they are.
pub(crate) struct There {
    /// By source and path: the hash of what Git has.
    in_git: BTreeMap<(String, String), String>,
    /// And of what waits beside it, with its number.
    beside: BTreeMap<(String, String), (u64, String)>,
    /// Texts in a repository that none of its files has.
    pub others: Vec<(String, usize)>,
}
impl There {
    pub fn read(dir: &Path, places: &[Place], brain: &gbrain_sources::Brain) -> Result<Self> {
        let (mut in_git, mut others) = (BTreeMap::new(), Vec::new());
        for p in places {
            let nothing = std::sync::Arc::new(|_: &'static str| ());
            let repo = gbrain_git::Repo::open(&dir.join(&p.root), &p.branch, nothing);
            let repo = repo.map_err(git)?;
            let Some(head) = repo.head().map_err(git)? else {
                continue;
            };
            let odd = repo.each_file(&head, |some| {
                for (path, bytes) in some {
                    in_git.insert((p.source.clone(), path), hash(&bytes));
                }
                Ok::<_, gbrain_git::Error>(())
            });
            for path in odd.map_err(git)? {
                in_git.insert((p.source.clone(), path), String::new());
            }
            let left = repo.others(&head).map_err(git)?.len();
            if left > 0 {
                others.push((p.source.clone(), left));
            }
        }
        let mut beside = BTreeMap::new();
        brain.engine().look(|all| {
            for (n, w) in all {
                for f in &w.saving.save.files {
                    let bytes = f.bytes.as_ref().map_or(String::new(), |b| hash(&b.0));
                    let name = (w.saving.source.clone(), f.path.clone());
                    beside.insert(name, (*n, bytes));
                }
            }
        });
        Ok(Self {
            in_git,
            beside,
            others,
        })
    }
    /// What is wrong with a page's file, and whether that is because Git has a private one.
    pub fn check(
        &mut self,
        page: &Page,
        path: &str,
        text: &str,
        stays_out: bool,
    ) -> Option<(bool, &'static str)> {
        let name = (page.source.clone(), path.to_string());
        let (git, beside) = (self.in_git.remove(&name), self.beside.remove(&name));
        let want = hash(text.as_bytes());
        if stays_out && git.is_some() {
            return Some((true, "its file is in Git, and it's private"));
        }
        let (there, number) = match (stays_out, git, beside) {
            (true, _, Some((n, h))) => (h, n),
            (false, Some(h), None) => (h, 0),
            (false, _, Some(_)) => return Some((false, "a save that isn't in Git yet")),
            _ => return Some((false, "missing")),
        };
        if there != want {
            Some((false, "it says something else"))
        } else if page.waits != number {
            Some((false, "the page doesn't know where it is"))
        } else {
            None
        }
    }
    /// Files of no page.
    pub fn left(self) -> impl Iterator<Item = (String, String)> {
        self.in_git.into_keys().chain(self.beside.into_keys())
    }
}
