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
use std::collections::{BTreeMap, BTreeSet};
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

/// A page's file, or why it has none.
pub(crate) fn file_of(
    page: &Page,
    body: &Body,
    text: Option<&str>,
    path: &str,
) -> std::result::Result<Text, String> {
    let said = read_as(page, path, text)?;
    let there = &said.content.page;
    if there.is_private() != page.is_private() {
        return Err("its file doesn't say who may read it".into());
    }
    if !page.is_private() && !said.private.is_empty() {
        return Err("its file would have private facts".into());
    }
    if !page.trust.is_empty() && lower(&page.trust, &there.trust) != there.trust {
        return Err("its file would be trusted more than the page".into());
    }
    if !has_all(&said.content.body, body, page.is_private()) {
        return Err("its file wouldn't have all of its text".into());
    }
    if plain(&there.frontmatter) != plain(&page.frontmatter) {
        return Err("its fields can't be written as they are".into());
    }
    Ok(said)
}
/// What the file of this name says, if it's this page's.
fn read_as(page: &Page, path: &str, text: Option<&str>) -> std::result::Result<Text, String> {
    let parts: Vec<&str> = path.split('/').collect();
    let (_, folders) = parts.split_last().unwrap_or((&"", &[]));
    let pages = gbrain_pages::Files;
    if !is_plain(path)
        || pages.slug(path).as_deref() != Some(&*page.slug)
        || parts.iter().any(|p| p.len() > 255)
        || folders.iter().any(|p| p.ends_with(".md"))
    {
        return Err("its name can't be the name of a file".into());
    }
    let Some(text) = text else {
        return Err("it came without a file".into());
    };
    let read = pages.read(&page.source, path, text.as_bytes());
    read.map_err(|why| format!("its file can't be read: {why}"))?
        .ok_or_else(|| "its file wouldn't be a page".into())
}

/// One page's file while the copy is made.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Staged {
    pub id: u64,
    pub source: String,
    pub path: String,
    pub how: How,
    /// The hash of what the repository that its source keeps has at that path, if it has anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub had: Option<String>,
    /// Whether everybody who is in may read it.
    pub open: bool,
    /// What it's marked by.
    pub text: String,
}

/// A repository that a source had before, and keeps. Nothing is written to it until the brain is in use.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checkout {
    pub source: String,
    pub root: PathBuf,
    pub branch: String,
    /// The one that the pages were held against. Whatever came after it is read once the brain is in use.
    pub commit: String,
    pub push: Push,
    #[serde(default)]
    pub stay_out: Vec<String>,
    #[serde(default)]
    pub left: BTreeMap<String, String>,
    #[serde(default)]
    pub remote_had: Vec<String>,
}
/// What a page and its file are to each other.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum How {
    /// Git has the page as it is.
    InGit,
    /// Git never gets it, because it's private, or because it never did.
    Beside,
    /// They say different things, and the page counts.
    Page,
    /// They say different things, and the file counts.
    File,
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Own {
    path: String,
    how: How,
    /// What Git has there.
    #[serde(default)]
    text: Option<String>,
}
impl Own {
    /// What the page's rows are marked by. `made`: the file that would be made of the page, or why there is none.
    pub fn read(
        self,
        page: &Page,
        body: &Body,
        made: std::result::Result<Option<String>, String>,
        to: &mut Staged,
    ) -> std::result::Result<Text, String> {
        to.path = self.path;
        to.how = self.how;
        to.had = self.text.as_ref().map(|t| hash(t.as_bytes()));
        let made = || {
            let made = made?;
            let said = file_of(page, body, made.as_deref(), &to.path)?;
            Ok::<_, String>((said, made.unwrap_or_default()))
        };
        let there = |text: Option<String>| {
            let said = read_as(page, &to.path, text.as_deref())?;
            Ok::<_, String>((said, text.unwrap_or_default()))
        };
        let (said, text) = match self.how {
            How::InGit => there(self.text)?,
            How::Beside | How::Page => made()?,
            // What only the page said goes when the file is read.
            How::File => made().or_else(|_| there(self.text))?,
        };
        to.text = text;
        Ok(said)
    }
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

/// The save that keeps a page beside Git, or that waits to go there. `commit`: the one that the source's repository was at, if it had one.
fn waiting(one: Staged, at: u64, commit: Option<&String>) -> Saving {
    let save = Save {
        id: format!("copied-{}", one.id),
        files: vec![File {
            path: one.path.clone(),
            bytes: Some(Bytes(one.text.into_bytes())),
            base: (commit.filter(|_| one.had.is_some()).cloned())
                .map_or(Base::Nothing, Base::Commit),
            from: None,
        }],
        who: itself(),
        with: String::new(),
        why: WHY.into(),
        at,
        settles: Vec::new(),
        asked: String::new(),
    };
    let mut it = Saving::new(&one.source, save);
    if one.how == How::Beside {
        let out = if one.open { &mut it.beside } else { &mut it.private };
        out.push(one.path);
    }
    it
}

/// After all rows are in: makes the repositories and all that is beside them, from the start if it was stopped. Gives where the files are.
pub(crate) fn finish(dir: &Path, store: &Store, checkouts: &[Checkout]) -> Result<Vec<Place>> {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let access = store.newest().access.clone();
    let mut repos = BTreeMap::new();
    let mut had = BTreeMap::new();
    for c in checkouts {
        let repo = gbrain_git::Repo::open(&c.root, &c.branch, still()).map_err(git)?;
        let head = repo.head().map_err(git)?;
        if !head.is_some_and(|head| repo.is_part_of(&c.commit, &head)) {
            return Err(Error::Refused(format!(
                "source_changed: the branch {} of {} doesn't have the commit {} any more, which the pages of {} were held against. Start again with an empty folder",
                c.branch,
                c.root.display(),
                c.commit,
                c.source
            )));
        }
        had.insert(c.source.clone(), c);
    }
    for s in access.sources.iter().filter(|s| !had.contains_key(&s.id)) {
        let root = dir.join(FILES).join(&s.id);
        let new = New::begin(&root, BRANCH, &itself(), WHY, at).map_err(git)?;
        repos.insert(s.id.clone(), new);
    }
    let (mut kept_out, mut counts) = (Vec::new(), Vec::new());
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
                let (id, how) = (one.id, one.how);
                let had = had.get(&one.source).map(|c| &c.commit);
                if how == How::File {
                    counts.push((one.source, one.path, text.content.page.slug.clone()));
                } else if how != How::InGit {
                    kept_out.push(waiting(one, at, had));
                    waits = COPIED_AT + kept_out.len() as u64;
                } else if had.is_none() {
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
            stay_out: Vec::new(),
            left: BTreeMap::new(),
            remote_had: Vec::new(),
        });
        commits.push((source, new.end().map_err(git)?));
    }
    for c in checkouts {
        places.push(Place {
            source: c.source.clone(),
            root: c.root.clone(),
            branch: c.branch.clone(),
            push: c.push.clone(),
            stay_out: c.stay_out.clone(),
            left: c.left.clone(),
            remote_had: c.remote_had.clone(),
        });
        commits.push((c.source.clone(), c.commit.clone()));
    }
    gbrain_git::to_disk();
    store.write(Durability::Immediate, |w| {
        let mut all = counts.iter();
        all.try_for_each(|(source, path, slug)| w.file_counts(source, path, slug))?;
        w.load_commits(&commits)
    })?;
    write_beside(store, dir, at, kept_out)?;
    Ok(places)
}

fn still() -> gbrain_git::Step {
    std::sync::Arc::new(|_: &'static str| ())
}

/// What the files of a copy have to be, against what they are.
pub(crate) struct There {
    /// By source and path: the hash of what Git has.
    in_git: BTreeMap<(String, String), String>,
    /// And of what waits beside it, with its number.
    beside: BTreeMap<(String, String), (u64, String)>,
    /// Sources whose repository was there before. It can have files that are no pages.
    kept: BTreeSet<String>,
    /// Texts in a repository that none of its files has.
    pub others: Vec<(String, usize)>,
}
impl There {
    pub fn read(dir: &Path, places: &[Place], brain: &gbrain_sources::Brain) -> Result<Self> {
        let (mut in_git, mut others, mut kept) = (BTreeMap::new(), Vec::new(), BTreeSet::new());
        for p in places {
            let repo = gbrain_git::Repo::open(&dir.join(&p.root), &p.branch, still());
            let repo = repo.map_err(git)?;
            // Somebody may have committed since to one that was there before.
            let was_there = p.root.is_absolute();
            let at = if was_there {
                brain.followed(&p.source)?
            } else {
                repo.head().map_err(git)?
            };
            let Some(head) = at else {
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
            if was_there {
                kept.insert(p.source.clone());
                continue;
            }
            let left = repo.others(&head).map_err(git)?.len();
            if left > 0 {
                others.push((p.source.clone(), left));
            }
        }
        let mut beside = BTreeMap::new();
        brain.engine().look(|all| {
            for (n, w) in all.iter() {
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
            kept,
            others,
        })
    }
    /// What is wrong with a page's file, and whether that is because Git has a private one.
    pub fn check(&mut self, page: &Page, file: &Staged) -> Option<(bool, &'static str)> {
        let name = (page.source.clone(), file.path.clone());
        let (git, beside) = (self.in_git.remove(&name), self.beside.remove(&name));
        let mut want = hash(file.text.as_bytes());
        let stays_out = matches!(file.how, How::Beside | How::Page);
        if self.kept.contains(&page.source) {
            if git != file.had {
                return Some((false, "Git has something else there"));
            }
            want = file.had.clone().filter(|_| !stays_out).unwrap_or(want);
        } else if stays_out && git.is_some() {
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
        let kept = self.kept;
        let in_git = self
            .in_git
            .into_keys()
            .filter(move |(source, _)| !kept.contains(source));
        in_git.chain(self.beside.into_keys())
    }
}
