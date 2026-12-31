//! The files of a copied brain. Each source gets a Git repository of its own in the copy's folder, and private pages wait beside it as they always do.
//! A page that no file can hold as it is stays without one, and says why.

use crate::copy::{Free, has_room};
use gbrain_git::{Base, Bytes, File, FilesOf, New, Save, hash, is_plain};
use gbrain_records::beside::AllWaiting;
use gbrain_records::files::{Pages, Text};
use gbrain_records::load::{COPIED_AT, copied_deletion, copied_save, write_beside};
use gbrain_records::reload::{Was, waiting_without};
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
/// While a copy is brought up to date: the sources whose repositories change with that.
const CHANGING: &str = "changing.json";
const BRANCH: &str = "main";
const WHY: &str = "Copy the pages from another brain";
const WHY_GONE: &str = "Delete the files of pages that were deleted in another brain";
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
    /// Files that Git has and the other brain deleted, with their pages, without a commit. That's still to be done.
    #[serde(default)]
    pub gone: Vec<String>,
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
    let staged = std::fs::remove_dir_all(dir.join(WAITING));
    for done in [staged, std::fs::remove_file(dir.join(CHANGING))] {
        if let Err(e) = done
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(e.into());
        }
    }
    Ok(())
}
/// The files of pages that come again.
pub(crate) fn forget_staged(dir: &Path) -> Result<()> {
    forget_after(dir, 0)
}

/// The save that keeps a page beside Git, or that waits to go there. `commit`: the one that the source's repository was at, if it had one.
fn waiting(one: Staged, at: u64, commit: Option<&String>) -> Saving {
    let save = Save {
        id: copied_save(one.id),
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

/// The save that takes a file out of Git which the other brain deleted. Somebody who changed it there since keeps it.
fn deleted(c: &Checkout, n: usize, at: u64) -> Saving {
    let save = Save {
        id: copied_deletion(&c.source, n),
        files: vec![File {
            path: c.gone[n].clone(),
            bytes: None,
            base: Base::Commit(c.commit.clone()),
            from: None,
        }],
        who: itself(),
        with: String::new(),
        why: WHY_GONE.into(),
        at,
        settles: Vec::new(),
        asked: String::new(),
    };
    Saving::new(&c.source, save)
}

fn now() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |d| d.as_secs())
}
fn changing(dir: &Path) -> Result<BTreeSet<String>> {
    match std::fs::read(dir.join(CHANGING)) {
        Ok(all) => Ok(serde_json::from_slice(&all)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(e) => Err(e.into()),
    }
}
/// The repository that this copy made for a source, if it's there with its commit.
fn made(dir: &Path, source: &str) -> Result<Option<(gbrain_git::Repo, String)>> {
    let root = dir.join(FILES).join(source);
    if !root.join(".git").exists() {
        return Ok(None);
    }
    let repo = gbrain_git::Repo::open(&root, BRANCH, still()).map_err(git)?;
    let head = repo.head().map_err(git)?;
    Ok(head.map(|head| (repo, head)))
}
/// Takes these files out of the repositories that this copy made. Before the store forgets where they were, or a copy that was stopped would keep them.
pub(crate) fn take_out(dir: &Path, all: &[Was]) -> Result<()> {
    let mut by_source: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for was in all.iter().filter(|w| !w.path.is_empty()) {
        by_source.entry(&was.source).or_default().push(&was.path);
    }
    let mut changes = changing(dir)?;
    changes.extend(by_source.keys().map(|s| (*s).to_string()));
    crate::copy::keep(dir, CHANGING, &serde_json::to_vec(&changes)?)?;
    for (source, paths) in by_source {
        if made(dir, source)?.is_none() {
            continue;
        }
        let root = dir.join(FILES).join(source);
        let mut new = New::again(&root, BRANCH, &itself(), WHY, now()).map_err(git)?;
        for path in paths {
            new.take_out(path).map_err(git)?;
        }
        new.only_commit().map_err(git)?;
    }
    gbrain_git::to_disk();
    Ok(())
}
/// The repositories that this copy made have only what their files say, and nothing that one said before.
pub(crate) fn forget_others(free: Free<'_>, dir: &Path) -> Result<()> {
    let there = match std::fs::read_dir(dir.join(FILES)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        there => there?,
    };
    for source in there {
        let source = source?.file_name();
        if let Some((repo, _)) = made(dir, &source.to_string_lossy())? {
            // Git writes them all once more before it deletes the old ones.
            has_room(free, dir, repo.taken().map_err(git)?)?;
            repo.forget_others().map_err(git)?;
        }
    }
    Ok(())
}

/// After all rows are in: makes the repositories and all that is beside them, from the start if it was stopped. `again`: the copy was whole before, and
/// these pages were taken out of it since. Gives where the files are.
pub(crate) fn finish(
    free: Free<'_>,
    dir: &Path,
    store: &Store,
    checkouts: &[Checkout],
    again: Option<&BTreeSet<u64>>,
) -> Result<Vec<Place>> {
    let at = now();
    let access = store.newest().access.clone();
    let (mut waiting_already, mut after) = (AllWaiting::new(), COPIED_AT);
    let mut changes = BTreeSet::new();
    if let Some(gone) = again {
        let deletions;
        (waiting_already, deletions) = waiting_without(dir, gone)?;
        store.write(Durability::None, |w| w.forget_saves(&deletions))?;
        after = store.snapshot()?.applied;
        changes = changing(dir)?;
        for source in staged_sources(dir)? {
            changes.insert(source);
        }
        crate::copy::keep(dir, CHANGING, &serde_json::to_vec(&changes)?)?;
    }
    if again.is_none() {
        // Of a copy that was stopped while it made them. If this fails, whoever makes them says so.
        std::fs::remove_dir_all(dir.join(FILES)).ok();
    }
    let kept: BTreeSet<_> = checkouts.iter().map(|c| c.source.as_str()).collect();
    let mut comes = 0;
    each_staged(dir, |one| {
        let (now, later) = takes(&one, kept.contains(&*one.source));
        comes += now + later;
        Ok(())
    })?;
    has_room(free, dir, comes)?;
    let (mut repos, mut same) = (BTreeMap::new(), Vec::new());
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
    if again.is_some() && dir.join(FILES).exists() {
        for there in std::fs::read_dir(dir.join(FILES))? {
            let there = there?;
            let id = there.file_name().to_string_lossy().into_owned();
            if had.contains_key(&id) || access.sources.iter().all(|s| s.id != id) {
                std::fs::remove_dir_all(there.path())?;
            }
        }
    }
    for s in access.sources.iter().filter(|s| !had.contains_key(&s.id)) {
        let root = dir.join(FILES).join(&s.id);
        let there = again.map_or(Ok(None), |_| made(dir, &s.id))?;
        let new = match there {
            Some((_, head)) if !changes.contains(&s.id) => {
                same.push((s.id.clone(), head));
                continue;
            }
            Some(_) => New::again(&root, BRANCH, &itself(), WHY, at),
            None => New::begin(&root, BRANCH, &itself(), WHY, at),
        };
        repos.insert(s.id.clone(), new.map_err(git)?);
    }
    let (mut kept_out, mut counts) = (Vec::new(), Vec::new());
    for (_, from) in staged_in(dir)? {
        let mut lines = BufReader::new(std::fs::File::open(from)?).lines();
        loop {
            let some: Vec<_> = lines.by_ref().take(PAGES_AT_ONCE).collect();
            if some.is_empty() {
                break;
            }
            has_room(free, dir, comes)?;
            let mut said = Vec::new();
            for line in some {
                let one: Staged = serde_json::from_str(&line?)?;
                comes -= takes(&one, kept.contains(&*one.source)).0;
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
                    waits = after + kept_out.len() as u64;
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
        same.push((source, new.end().map_err(git)?));
    }
    same.sort();
    for (source, commit) in same {
        places.push(Place {
            source: source.clone(),
            root: Path::new(FILES).join(&source),
            branch: BRANCH.into(),
            push: Push::Never,
            stay_out: Vec::new(),
            left: BTreeMap::new(),
            remote_had: Vec::new(),
        });
        commits.push((source, commit));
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
    for c in checkouts {
        kept_out.extend((0..c.gone.len()).map(|n| deleted(c, n, at)));
    }
    gbrain_git::to_disk();
    store.write(Durability::Immediate, |w| {
        let mut all = counts.iter();
        all.try_for_each(|(source, path, slug)| w.file_counts(source, path, slug))?;
        w.load_commits(&commits)
    })?;
    write_beside(store, dir, at, after, waiting_already, kept_out)?;
    Ok(places)
}
/// What a page's file takes when it's put in its place: at once, and once all of them are. `kept`: its source has its own repository.
fn takes(one: &Staged, kept: bool) -> (u64, u64) {
    let text = one.text.len() as u64;
    match one.how {
        // Git's copy, and the file in the folder, which gets whole blocks.
        How::InGit if !kept => (text / 2, text.next_multiple_of(4096)),
        How::InGit | How::File => (0, 0),
        How::Beside | How::Page => (0, text * 3 / 2),
    }
}
fn each_staged(dir: &Path, mut see: impl FnMut(Staged) -> Result<()>) -> Result<()> {
    for (_, at) in staged_in(dir)? {
        for line in BufReader::new(std::fs::File::open(at)?).lines() {
            see(serde_json::from_str(&line?)?)?;
        }
    }
    Ok(())
}
/// Whose pages have files that wait for their repository.
fn staged_sources(dir: &Path) -> Result<BTreeSet<String>> {
    #[derive(Deserialize)]
    struct Of {
        source: String,
    }
    let mut all = BTreeSet::new();
    for (_, at) in staged_in(dir)? {
        for line in BufReader::new(std::fs::File::open(at)?).lines() {
            all.insert(serde_json::from_str::<Of>(&line?)?.source);
        }
    }
    Ok(all)
}

fn still() -> gbrain_git::Step {
    std::sync::Arc::new(|_: &'static str| ())
}

/// What the files of a copy have to be, against what they are.
pub(crate) struct There<'a> {
    brain: &'a gbrain_sources::Brain,
    in_git: InGit,
    /// By source and path: the number of what waits beside it.
    beside: BTreeMap<(String, String), u64>,
    /// Sources whose repository was there before. It can have files that are no pages.
    kept: BTreeSet<String>,
    /// Texts in a repository that none of its files has.
    pub others: Vec<(String, usize)>,
}
/// What Git has.
enum InGit {
    /// By source and path: the hash of each file.
    All(BTreeMap<(String, String), String>),
    /// By source: where one is looked up.
    Some(BTreeMap<String, FilesOf>),
}
impl InGit {
    fn take(&mut self, name: &(String, String)) -> Result<Option<String>> {
        match self {
            Self::All(all) => Ok(all.remove(name)),
            Self::Some(repos) => {
                let Some(files) = repos.get_mut(&name.0) else {
                    return Ok(None);
                };
                let found = files.get(&name.1).map_err(git)?;
                Ok(found.map(|bytes| hash(&bytes)))
            }
        }
    }
}
impl<'a> There<'a> {
    /// `only_some`: not every page is asked for, so nothing can be said about files that no page has.
    pub fn read(
        dir: &Path,
        places: &[Place],
        brain: &'a gbrain_sources::Brain,
        only_some: bool,
    ) -> Result<Self> {
        let (mut in_git, mut others, mut kept) = (BTreeMap::new(), Vec::new(), BTreeSet::new());
        let mut some = BTreeMap::new();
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
            if only_some {
                some.insert(p.source.clone(), repo.files_of(&head).map_err(git)?);
                if was_there {
                    kept.insert(p.source.clone());
                }
                continue;
            }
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
                // One that takes a file out of Git is of no page.
                for f in w.saving.save.files.iter().filter(|f| f.bytes.is_some()) {
                    beside.insert((w.saving.source.clone(), f.path.clone()), *n);
                }
            }
        });
        Ok(Self {
            brain,
            in_git: if only_some {
                InGit::Some(some)
            } else {
                InGit::All(in_git)
            },
            beside,
            kept,
            others,
        })
    }
    /// What is wrong with a page's file, and whether that is because Git has a private one.
    pub fn check(&mut self, page: &Page, file: &Staged) -> Result<Option<(bool, &'static str)>> {
        let name = (page.source.clone(), file.path.clone());
        let (git, beside) = (self.in_git.take(&name)?, self.beside.remove(&name));
        let beside = beside.map(|n| (n, self.waits(n, &name.1)));
        Ok(self.compare(page, file, git, beside))
    }
    /// The hash of a file in the save of this number.
    fn waits(&self, n: u64, path: &str) -> String {
        let mut found = String::new();
        self.brain.engine().look(|all| {
            let files = all.get(&n).into_iter().flat_map(|w| &w.saving.save.files);
            for f in files.filter(|f| f.path == path) {
                found = f.bytes.as_ref().map_or(String::new(), |b| hash(&b.0));
            }
        });
        found
    }
    fn compare(
        &self,
        page: &Page,
        file: &Staged,
        git: Option<String>,
        beside: Option<(u64, String)>,
    ) -> Option<(bool, &'static str)> {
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
        let (InGit::All(in_git), beside) = (self.in_git, self.beside) else {
            return Vec::new().into_iter();
        };
        let in_git = in_git
            .into_keys()
            .filter(move |(source, _)| !kept.contains(source));
        in_git.chain(beside.into_keys()).collect::<Vec<_>>().into_iter()
    }
}
