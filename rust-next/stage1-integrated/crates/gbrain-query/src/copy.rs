//! A whole brain from another database, and whether all of it is here. Both take the same lines, so whoever reads the other database does it once
//! for a copy and once more to compare. Neither knows which database it is, and a brain whose pages are files needs only another `load` and `there`.
//!
//! Pages come first, then facts, both in the order of their numbers, so a copy that was stopped goes on after the last one.

use crate::brain::{Brain, COLUMNS, Columns, RECORDS, SOURCES, indexed};
use crate::filed::{self, Checkout, How, Own, Staged, There, file_of};
use crate::records::Records;
use gbrain_records::access::Caller;
use gbrain_records::files::Text;
use gbrain_records::load::{COPIED_AT, Whole};
use gbrain_records::reload::Was;
use gbrain_records::rows::{
    Body, Change, Chunk, Fact, Link, Member, Page, Settings, Source, Take, TimelineEntry, Version,
    long_as_text,
};
use gbrain_records::store::{Error, New, Result, Store};
use gbrain_search::{Indexes, Of, Origin};
use gbrain_sources::Place;
use redb::Durability;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::Permissions;
use std::io::{BufRead, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

/// What the copy is of. While there is no brain yet, it says that one was begun.
pub(crate) const COPY_OF: &str = "copy.json";
/// It's there once all that was saved here is back in the other brain. With `given_up` in it, that one goes on without what was saved here:
/// `gbrain engine back --discard` writes it so, in the one file that the programs before this one look for too.
pub(crate) const MOVED_BACK: &str = "moved-back.json";
/// How much is in memory before it goes to the disk.
const BATCH_BYTES: usize = 48 << 20;
const BATCH_PAGES: usize = 2000;
const CACHE_BYTES: usize = 256 << 20;
/// What a copy leaves free on its disk. The brain it's a copy of can be on the same one, and couldn't save any more either.
const SPARE: u64 = 256 << 20;
/// How many differences are told. All are counted.
const TOLD: usize = 100;

/// The first line. `from` is anything that says which brain it is, and in which state: a copy goes on only with the same.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Begin {
    pub from: Value,
    pub columns: Columns,
    /// The sources that keep the repository they have.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checkouts: Vec<Checkout>,
    /// The other brain goes on while it's copied, and `change` brings what it saved meanwhile.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub goes_on: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Line {
    Begin(Begin),
    Member(Member),
    Source(Source),
    Settings(Settings),
    Page(Box<CopiedPage>),
    Fact {
        id: u64,
        fact: Box<Fact>,
        open: bool,
    },
    /// A text that was purged there.
    Purged {
        source: String,
        content_hash: String,
    },
    /// Words nobody may see again.
    Withdrawn {
        source: String,
        subject: String,
        fingerprint: String,
    },
    /// Pages and facts that are different by now, or gone.
    Gone {
        ids: Vec<u64>,
    },
    End {},
}

/// `open` says that everybody who may read its source reads it there. Fields that are JSON there come as text, so that no number is rounded on the way.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CopiedPage {
    id: u64,
    open: bool,
    private: bool,
    /// Only its owner reads it there, although it doesn't say so: for what it was made from. The store works that out itself.
    #[serde(default)]
    made_from: bool,
    page: Page,
    /// What its file says. Without private rows, unless the page or its whole source is private.
    #[serde(default)]
    file: Option<String>,
    /// Why it has none.
    #[serde(default)]
    no_file: Option<String>,
    /// Where it is in the repository that its source keeps.
    #[serde(default)]
    own: Option<Own>,
    body: Body,
    chunks: Vec<Chunk>,
    /// By column: the chunk, and its numbers as eight hexadecimal digits each.
    vectors: BTreeMap<String, Vec<(u32, String)>>,
    /// And whether each is private.
    versions: Vec<(u64, bool, Version)>,
    links: Vec<(u64, Link)>,
    entries: Vec<(u64, TimelineEntry)>,
    takes: Vec<(u64, Take)>,
}

struct Ready {
    id: u64,
    name: String,
    open: bool,
    whole: Whole,
    vectors: BTreeMap<String, Vec<(u32, Origin, Vec<f32>)>>,
    /// Its file and what that says, or why there is none. Nothing for a deleted page.
    filed: Option<std::result::Result<(Staged, Text), String>>,
}

pub(crate) fn bad<T>(what: &str, why: impl std::fmt::Display) -> Result<T> {
    Err(Error::Refused(format!("bad_line: {what}: {why}")))
}

/// Something else than an object stays in `kept` alone. A mark that isn't written there is written here: the store has no other.
fn fields(text: &mut Value, private: bool) -> std::result::Result<(), serde_json::Error> {
    let read: Value = serde_json::from_str(text.as_str().unwrap_or("{}"))?;
    let mut read = if read.is_object() { read } else { json!({}) };
    long_as_text(&mut read);
    if private {
        read["visibility"] = "private".into();
    }
    *text = read;
    Ok(())
}

fn numbers(hex: &str) -> Option<Vec<f32>> {
    let part = |b: &[u8]| u32::from_str_radix(std::str::from_utf8(b).ok()?, 16).ok();
    let all: Option<Vec<f32>> = hex
        .as_bytes()
        .chunks(8)
        .map(|b| part(b).filter(|_| b.len() == 8).map(f32::from_bits))
        .collect();
    all.filter(|v| v.iter().all(|x| x.is_finite()))
}

impl CopiedPage {
    fn ready(mut self) -> Result<Ready> {
        let name = format!("{}/{}", self.page.source, self.page.slug);
        let mut marks = fields(&mut self.page.frontmatter, self.private);
        for (_, private, v) in &mut self.versions {
            marks = marks.and(fields(&mut v.frontmatter, *private));
        }
        if let Err(e) = marks {
            return bad(&name, e);
        }
        let mut vectors = BTreeMap::new();
        for (column, all) in self.vectors {
            let mut ready = Vec::new();
            for (n, hex) in all {
                let (Some(v), Some(c)) = (numbers(&hex), self.chunks.get(n as usize)) else {
                    return bad(&name, "an embedding isn't one");
                };
                ready.push((n, Origin::of(&column, &c.text), v));
            }
            vectors.insert(column, ready);
        }
        let filed = self.page.deleted_at.is_none().then(|| {
            let mut staged = Staged {
                id: self.id,
                source: self.page.source.clone(),
                path: format!("{}.md", self.page.slug),
                how: if self.page.is_private() || self.made_from {
                    How::Beside
                } else {
                    How::InGit
                },
                had: None,
                open: !self.page.is_private(),
                text: String::new(),
            };
            let file = self.no_file.take().map_or(Ok(self.file.take()), Err);
            let said = match self.own.take() {
                None => {
                    let file = file?;
                    let said = file_of(&self.page, &self.body, file.as_deref(), &staged.path)?;
                    staged.text = file.unwrap_or_default();
                    said
                }
                Some(own) => own.read(&self.page, &self.body, file, &mut staged)?,
            };
            self.page.path.clone_from(&staged.path);
            Ok((staged, said))
        });
        Ok(Ready {
            filed,
            id: self.id,
            name,
            open: self.open,
            whole: Whole {
                page: self.page,
                body: self.body,
                chunks: self.chunks,
                versions: (self.versions.into_iter()).map(|v| (v.0, v.2)).collect(),
                links: self.links,
                entries: self.entries,
                takes: self.takes,
            },
            vectors,
        })
    }
}

fn read(line: std::io::Result<String>) -> Result<Line> {
    serde_json::from_str(&line?).or_else(|e| bad("a line can't be read", e))
}
fn first(lines: &mut impl Iterator<Item = std::io::Result<String>>) -> Result<Begin> {
    match lines.next().map(read).transpose()? {
        Some(Line::Begin(b)) => Ok(b),
        _ => bad("the first line", "it has to say what comes"),
    }
}
pub(crate) fn tell(out: &mut impl Write, what: &Value) -> Result<()> {
    writeln!(out, "{what}")?;
    Ok(out.flush()?)
}

/// What the brain in this folder is a copy of.
pub(crate) fn copy_of(dir: &Path) -> Result<Option<Begin>> {
    match std::fs::read(dir.join(COPY_OF)) {
        Ok(kept) => Ok(Some(serde_json::from_slice(&kept)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn is_whole(dir: &Path) -> Result<bool> {
    Store::is_whole(dir, CACHE_BYTES)
}
/// Whether somebody went back without what was saved in this folder.
pub(crate) fn is_given_up(dir: &Path) -> bool {
    says(dir, "given_up")
}
/// Everything is in the other brain. A file that can't be read doesn't say so.
pub(crate) fn has_moved_back(dir: &Path) -> bool {
    said(dir).is_some_and(|v| v.as_object().is_some_and(|v| v.is_empty()))
}
pub(crate) fn says(dir: &Path, what: &str) -> bool {
    said(dir).is_some_and(|v| v[what] == true)
}
fn said(dir: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(dir.join(MOVED_BACK)).ok()?).ok()
}
/// Whether there is something to open, if it's a copy. That it's whole shows when it's opened.
pub fn is_ready(dir: &Path) -> Result<()> {
    if !dir.join(COPY_OF).exists() {
        return Ok(());
    }
    if is_given_up(dir) {
        return Err(Error::Refused(format!(
            "given_up: somebody went back to the old brain without what was saved here. That one is in use now, and nothing is saved here any more. To open this one all the same, delete {MOVED_BACK} in its folder"
        )));
    }
    if dir.join(MOVED_BACK).exists() {
        return Err(Error::Refused(
            "moved_back: this brain was moved back to the one it was copied from, with all that was saved here. That one is in use now, and nothing is saved here any more".into(),
        ));
    }
    if !dir.join(RECORDS).exists() {
        return Err(Error::Refused(format!(
            "copy_damaged: {RECORDS} is missing from this copy, and its files don't have everything that was in it. Put it back, or copy the brain again into an empty folder"
        )));
    }
    Ok(())
}
/// It names a folder.
fn has_a_name(s: &Source) -> Result<()> {
    if s.id.contains('/') || !gbrain_git::is_plain(&s.id) {
        return bad(&s.id, "a source can't have this name");
    }
    Ok(())
}

/// How much the disk of a folder has free, if it says so.
pub type Free<'a> = &'a dyn Fn(&Path) -> std::io::Result<Option<u64>>;
/// Whether that disk has room for what comes next. Asked before it's written, since a full disk stops everybody else on it too.
pub(crate) fn has_room(free: Free<'_>, dir: &Path, comes: u64) -> Result<()> {
    let need = comes.saturating_add(SPARE);
    match free(dir)? {
        Some(left) if left < need => Err(Error::Refused(format!(
            "disk_full: the disk that has {} has {} MB left, and the copy needs {} MB to go on without filling it. Make room there and run the same command again, or delete that folder if you don't want the copy",
            dir.display(),
            left >> 20,
            need.div_ceil(1 << 20)
        ))),
        _ => Ok(()),
    }
}

/// Answers the first line with the number it goes on after, or with `whole` if everything is in already. Until the last line is in, the brain
/// doesn't open.
pub fn copy(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    copy_to(&gbrain_git::free, dir, lines, out)
}
/// The same to a disk with this much free.
pub fn copy_to(
    free: Free<'_>,
    dir: &Path,
    lines: impl BufRead,
    out: &mut impl Write,
) -> Result<()> {
    // The repositories come last, and nobody should wait hours to hear that they can't be made here. Not asked where this was started: Git refuses to
    // say anything in a folder whose repository is broken.
    gbrain_git::check_git(Path::new("/")).map_err(filed::git)?;
    let mut lines = lines.lines();
    let begin = first(&mut lines)?;
    match copy_of(dir)? {
        Some(was) if was == begin => {}
        // Whoever sends it knows what has changed since, and brings that afterwards.
        Some(was) if was.goes_on && begin.goes_on && was.columns == begin.columns => {
            keep(dir, COPY_OF, &serde_json::to_vec(&begin)?)?;
        }
        Some(_) => {
            return Err(Error::Refused("source_changed: the other brain has changed since this copy was begun, or it's another one. Nothing was copied. Start again with an empty folder".into()));
        }
        None => {
            // One that was stopped before it had both of the files below is none yet.
            let begun = [
                COLUMNS.into(),
                format!("{COLUMNS}.new"),
                format!("{COPY_OF}.new"),
            ];
            let mut there = dir
                .exists()
                .then(|| std::fs::read_dir(dir))
                .transpose()?
                .into_iter()
                .flatten();
            if there.any(|e| {
                e.map_or(true, |e| {
                    !begun.iter().any(|name| e.file_name() == name.as_str())
                })
            }) {
                return Err(Error::Refused("folder_not_empty: there is something in this folder that isn't a copy. Name an empty one".into()));
            }
            std::fs::create_dir_all(dir)?;
            std::fs::set_permissions(dir, Permissions::from_mode(0o700))?;
            for (name, what) in [
                (COLUMNS, serde_json::to_vec(&begin.columns)?),
                (COPY_OF, serde_json::to_vec(&begin)?),
            ] {
                keep(dir, name, &what)?;
            }
        }
    }
    if is_whole(dir)? {
        filed::forget(dir)?;
        return tell(out, &json!({ "whole": true }));
    }
    let new = New {
        brain: u128::from_be_bytes(random()?),
        salt: random()?,
        applied: COPIED_AT,
    };
    let store = if dir.join(RECORDS).exists() {
        Store::open_begun(dir, CACHE_BYTES)?
    } else {
        Store::rebuild(dir, CACHE_BYTES, Default::default(), &new)?
    };
    if store.is_changing()? {
        return Err(Error::Refused(CHANGE_AGAIN.into()));
    }
    let mut target = Target::of(free, dir, store, begin.columns)?;
    target.last = target.store.snapshot()?.numbered_to()?;
    target.forget_unsaved()?;
    filed::forget_after(dir, target.last)?;
    tell(out, &json!({ "after": target.last }))?;
    target.receive(lines, out)?;
    target.end(&begin.checkouts, None)?;
    tell(out, &json!({ "whole": true }))
}
const CHANGE_AGAIN: &str = "copy_not_finished: what changed in the other brain since this copy was begun isn't all here. Run the same command again to go on";

/// Brings a whole copy up to date that nobody uses yet. First come the numbers of all that is different or gone in the other brain, then all that is
/// different as it is now, and everything that isn't on a page. Until the last line is in, the brain doesn't open. If it was stopped, the numbers of that
/// time have to come again.
pub fn change(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    change_on(&gbrain_git::free, dir, lines, out)
}
/// The same on a disk with this much free.
pub fn change_on(
    free: Free<'_>,
    dir: &Path,
    lines: impl BufRead,
    out: &mut impl Write,
) -> Result<()> {
    let mut lines = lines.lines();
    let begin = first(&mut lines)?;
    if !copy_of(dir)?.is_some_and(|was| was.goes_on && was.columns == begin.columns) {
        return Err(Error::Refused(
            "not_a_copy: this folder has no copy that was made to go on with this brain".into(),
        ));
    }
    // The copy is still whole, and stays so.
    has_room(free, dir, 0)?;
    let store = Store::open_copied(dir, CACHE_BYTES)?;
    let mut target = Target::of(free, dir, store, begin.columns.clone())?;
    let mut text = 0;
    target.store.write(Durability::Immediate, |w| {
        text = w.load_more()?;
        Ok(())
    })?;
    target.text = text;
    keep(dir, COPY_OF, &serde_json::to_vec(&begin)?)?;
    filed::forget_staged(dir)?;
    tell(out, &json!({ "changes": text }))?;

    let (mut gone, mut next) = (BTreeSet::new(), None);
    for line in lines.by_ref() {
        match read(line)? {
            Line::Gone { ids } => gone.extend(ids),
            other => {
                next = Some(other);
                break;
            }
        }
    }
    let before = target.store.snapshot()?.unchecked().counted_of(&gone)?;
    let files = target.files_of(&gone)?;
    filed::take_out(dir, &files)?;
    let all: Vec<u64> = gone.iter().copied().collect();
    for some in all.chunks(BATCH_PAGES) {
        target.store.write(Durability::None, |w| {
            some.iter().try_for_each(|id| w.unload(*id).map(drop))
        })?;
    }
    target.store.write(Durability::Immediate, |_| Ok(()))?;
    // A page that comes back without a vector would keep the one it had. Its words go with the next text, or with the first opening.
    let pages: Vec<u32> = all
        .iter()
        .filter_map(|id| u32::try_from(*id).ok())
        .collect();
    for column in target.columns.keys() {
        target.indexes.column(column)?.purge(&pages)?;
    }
    tell(out, &json!({ "taken_out": all.len() }))?;

    if let Some(line) = next.filter(|l| !matches!(l, Line::End {})) {
        target.take(line)?;
        target.receive(lines, out)?;
    }
    target.store.write(Durability::None, |w| {
        gone.iter().try_for_each(|id| w.is_back(*id))
    })?;
    let after = target.store.snapshot()?.unchecked().counted_of(&gone)?;
    target.end(&begin.checkouts, Some(&gone))?;
    tell(
        out,
        &json!({ "whole": true, "rows": { "before": before, "after": after } }),
    )
}

/// How many rows of each kind are in this copy. That reads all of it.
pub fn counted(dir: &Path) -> Result<Value> {
    is_ready(dir)?;
    let store = Store::open(dir, CACHE_BYTES)?;
    let now = store.snapshot()?;
    Ok(json!(now.unchecked().counted()?))
}

/// Lets a copy forget what its repositories had before its last changes. Nobody may use them meanwhile.
pub fn tidy(dir: &Path) -> Result<()> {
    is_ready(dir)?;
    filed::forget_others(&gbrain_git::free, dir)
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0; N];
    std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut b)?;
    Ok(b)
}
pub(crate) fn keep(dir: &Path, name: &str, what: &[u8]) -> Result<()> {
    let part = dir.join(format!("{name}.new"));
    std::fs::write(&part, what)?;
    std::fs::File::open(&part)?.sync_all()?;
    std::fs::rename(&part, dir.join(name))?;
    Ok(std::fs::File::open(dir)?.sync_all()?)
}

enum Item {
    Page(Box<Ready>),
    Fact(u64, Box<Fact>),
    Change(Box<Change>),
    Purged(String, String),
    Withdrawn(String, String, String),
}

struct Target<'a> {
    free: Free<'a>,
    dir: PathBuf,
    store: Store,
    indexes: Indexes,
    columns: Columns,
    batch: Vec<Item>,
    bytes: usize,
    last: u64,
    /// The number that the indexes have the words under.
    text: u64,
}

impl<'a> Target<'a> {
    fn of(free: Free<'a>, dir: &Path, store: Store, columns: Columns) -> Result<Self> {
        let named = columns.iter().map(|(name, dims)| (name.as_str(), *dims));
        let named: Vec<_> = named.collect();
        let of = Of {
            brain: store.id(),
            made: store.made(),
        };
        Ok(Self {
            free,
            dir: dir.into(),
            indexes: Indexes::open(&dir.join("search"), of, &named)?,
            store,
            columns,
            batch: Vec::new(),
            bytes: 0,
            last: 0,
            text: COPIED_AT,
        })
    }
    /// Until the last line.
    fn receive(
        &mut self,
        lines: impl Iterator<Item = std::io::Result<String>>,
        out: &mut impl Write,
    ) -> Result<()> {
        for line in lines {
            let line = line?;
            self.bytes += line.len();
            match read(Ok(line))? {
                Line::End {} => return self.save(),
                other => self.take(other)?,
            }
            if self.bytes > BATCH_BYTES || self.batch.len() >= BATCH_PAGES {
                self.save()?;
                tell(out, &json!({ "saved_to": self.last }))?;
            }
        }
        // What is in stays. Whoever sent it was stopped.
        self.save()?;
        Err(Error::Refused(
            "copy_cut_short: the other side stopped before the end. Run it again to go on".into(),
        ))
    }
    fn take(&mut self, line: Line) -> Result<()> {
        let item = match line {
            Line::Begin(_) => return bad("a line", "there is a first one already"),
            Line::Gone { .. } => return bad("a line", "what is gone comes first"),
            Line::End {} => return bad("a line", "nothing comes after the last one"),
            Line::Page(p) => {
                let ready = p.ready()?;
                if ready.id <= self.last {
                    return bad(&ready.name, "it's not in order");
                }
                self.last = ready.id;
                Item::Page(Box::new(ready))
            }
            Line::Fact { id, fact, .. } => {
                if id <= self.last {
                    return bad("a fact", "it's not in order");
                }
                self.last = id;
                Item::Fact(id, fact)
            }
            Line::Member(m) => Item::Change(Box::new(Change::PutMember(m))),
            Line::Source(s) => {
                has_a_name(&s)?;
                Item::Change(Box::new(Change::PutSource(s)))
            }
            Line::Settings(s) => Item::Change(Box::new(Change::PutSettings(s))),
            Line::Purged {
                source,
                content_hash,
            } => Item::Purged(source, content_hash),
            Line::Withdrawn {
                source,
                subject,
                fingerprint,
            } => Item::Withdrawn(source, subject, fingerprint),
        };
        self.batch.push(item);
        Ok(())
    }
    /// All rows are in. `again`: those that were taken out before.
    fn end(self, checkouts: &[Checkout], again: Option<&BTreeSet<u64>>) -> Result<()> {
        let dir = self.dir.clone();
        let places = filed::finish(self.free, &dir, &self.store, checkouts, again)?;
        keep(&dir, SOURCES, &serde_json::to_vec_pretty(&places)?)?;
        self.store.write(Durability::Immediate, |w| w.copied())?;
        drop(self);
        filed::forget(&dir)?;
        // Opened once, so that whatever the indexes lack is there before anybody searches.
        drop(Brain::open_still(&dir)?);
        Ok(())
    }
    /// Where the files of these pages are.
    fn files_of(&self, pages: &BTreeSet<u64>) -> Result<Vec<Was>> {
        let now = self.store.snapshot()?;
        let mut all = Vec::new();
        for id in pages {
            if let Some(p) = now.unchecked().get::<Page>(*id, 0)? {
                all.push(Was {
                    source: p.source,
                    path: p.path,
                });
            }
        }
        Ok(all)
    }
    /// The indexes are on disk before the store, so after a kill they can have pages that it doesn't.
    fn forget_unsaved(&self) -> Result<()> {
        let mut all = self.indexes.text().pages();
        for name in self.columns.keys() {
            all |= self.indexes.column(name)?.pages();
        }
        let gone: Vec<u32> = all
            .into_iter()
            .filter(|p| u64::from(*p) > self.last)
            .collect();
        Ok(self.indexes.purge(&gone)?)
    }
    fn save(&mut self) -> Result<()> {
        // The rows, the words for the search and what waits for its repository.
        has_room(self.free, &self.dir, 2 * self.bytes as u64)?;
        let mut batch = std::mem::take(&mut self.batch);
        self.bytes = 0;
        let mut files = Vec::new();
        for item in &mut batch {
            if let Item::Page(p) = item {
                files.extend(p.filed.take().and_then(|f| f.ok()).map(|f| f.0));
            }
        }
        filed::stage(&self.dir, &files)?;
        drop(files);
        for item in &batch {
            let Item::Page(p) = item else { continue };
            let text = indexed(
                &p.whole.page.title,
                p.whole.chunks.iter().map(|c| c.text.as_str()),
            );
            let text: Vec<_> = text.iter().map(|(n, t)| (*n, t.as_str())).collect();
            let page = u32::try_from(p.id).or_else(|e| bad(&p.name, e))?;
            self.indexes.put_text(page, self.text, &text)?;
            for (column, all) in &p.vectors {
                let all: Vec<_> = all.iter().map(|(n, o, v)| (*n, *o, v.as_slice())).collect();
                self.indexes.put_vectors(column, page, self.text, &all)?;
            }
        }
        self.indexes.flush()?;
        self.store.write(Durability::Immediate, |w| {
            for item in &batch {
                match item {
                    Item::Page(p) => w.load_page_at(p.id, &p.whole, self.text),
                    Item::Fact(id, f) => w.load_fact(*id, f),
                    Item::Change(c) => w.apply(c, COPIED_AT, 0).map(drop),
                    Item::Purged(source, hash) => w.load_purged(source, hash),
                    Item::Withdrawn(source, subject, print) => {
                        w.load_withdrawn(source, subject, print)
                    }
                }?;
            }
            Ok(())
        })
    }
}

/// Where the files of a copy are, from its folder.
fn places_of(dir: &Path) -> Result<Vec<Place>> {
    Ok(serde_json::from_slice(&std::fs::read(dir.join(SOURCES))?)?)
}

fn is_none(n: &u64) -> bool {
    *n == 0
}
/// How many pages have a file, and which have none.
#[derive(Debug, Default, Serialize)]
struct Filed {
    in_git: u64,
    kept_out: u64,
    /// Their files in Git say something else. These pages count, and get there with the first commit.
    #[serde(skip_serializing_if = "is_none")]
    page_counts: u64,
    /// And here the files count.
    #[serde(skip_serializing_if = "is_none")]
    file_counts: u64,
    deleted: u64,
    none: Vec<Value>,
}
impl Filed {
    fn see(&mut self, p: &Option<std::result::Result<(Staged, Text), String>>, name: &str) {
        match p {
            None => self.deleted += 1,
            Some(Ok((f, _))) => {
                *match f.how {
                    How::InGit => &mut self.in_git,
                    How::Beside => &mut self.kept_out,
                    How::Page => &mut self.page_counts,
                    How::File => &mut self.file_counts,
                } += 1
            }
            Some(Err(why)) => self.none.push(json!({ "name": name, "why": why })),
        }
    }
}

/// Which rows differ, by what they are. The first are named.
#[derive(Debug, Default, Serialize)]
pub struct Differences {
    pub count: u64,
    pub first: Vec<Value>,
}
impl Differences {
    fn add(&mut self, what: &str, name: &str, how: Value) {
        self.count += 1;
        if self.first.len() < TOLD {
            self.first
                .push(json!({ "what": what, "name": name, "how": how }));
        }
    }
    /// The fields that aren't the same.
    fn row(
        &mut self,
        what: &str,
        name: &str,
        wanted: &impl Serialize,
        there: &impl Serialize,
    ) -> Result<()> {
        let (a, b) = (serde_json::to_value(wanted)?, serde_json::to_value(there)?);
        if a == b {
            return Ok(());
        }
        let keys = |v: &Value| {
            v.as_object()
                .into_iter()
                .flat_map(|o| o.keys().cloned())
                .collect::<BTreeSet<_>>()
        };
        let other: Vec<String> = (&keys(&a) | &keys(&b))
            .into_iter()
            .filter(|k| a.get(k) != b.get(k))
            .collect();
        self.add(what, name, json!({ "other_fields": other }));
        Ok(())
    }
    fn rows<T: Serialize>(
        &mut self,
        what: &str,
        name: &str,
        wanted: &[(u64, T)],
        there: &[(u64, T)],
    ) -> Result<()> {
        let mut left: BTreeMap<u64, &T> = there.iter().map(|(n, t)| (*n, t)).collect();
        for (n, row) in wanted {
            let name = format!("{name} #{n}");
            match left.remove(n) {
                Some(t) => self.row(what, &name, row, t)?,
                None => self.add(what, &name, "missing".into()),
            }
        }
        for n in left.keys() {
            self.add(what, &format!("{name} #{n}"), "extra".into());
        }
        Ok(())
    }
}

/// Compares each line with what is here. Answers the first one with what the copy was made from, and says at the end what differs: private marks first, then everything else. It changes nothing.
pub fn compare(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    compare_with(dir, lines, out, false)
}
/// The same for only some pages and facts. That there is nothing else isn't proved.
pub fn compare_some(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    compare_with(dir, lines, out, true)
}
fn compare_with(
    dir: &Path,
    lines: impl BufRead,
    out: &mut impl Write,
    only_some: bool,
) -> Result<()> {
    let mut lines = lines.lines();
    let begin = first(&mut lines)?;
    let Some(was) = copy_of(dir)?.filter(|was| was.columns == begin.columns) else {
        return Err(Error::Refused(
            "not_a_copy: this folder has no copy of a brain with these embeddings".into(),
        ));
    };
    let brain = Brain::open_still(dir)?;
    let (Records::Followed(files), false) = (&brain.records, filed::is_waiting(dir)) else {
        return Err(Error::Refused(
            "copy_not_finished: the files of this copy aren't all there. Run the copy again to go on"
                .into(),
        ));
    };
    let mut files = There::read(dir, &places_of(dir)?, files, only_some)?;
    let mut filed = Filed::default();
    tell(out, &json!({ "from": was.from }))?;
    let now = brain.records.store().snapshot()?;
    let there = now.unchecked();
    // Somebody that no source is closed to, but who owns none.
    let access = there.read_access()?;
    let everywhere = Caller {
        sources: Some(access.sources.iter().map(|s| s.id.clone()).collect()),
        ..Caller::default()
    };
    let found = brain.records.store().newest().readable(&everywhere);
    let (mut marks, mut other, mut stricter) = (
        Differences::default(),
        Differences::default(),
        Differences::default(),
    );
    let (mut last, mut last_fact, mut ended) = (0, 0, false);
    let (mut members, mut sources, mut settings) =
        (BTreeSet::new(), BTreeSet::new(), Settings::default());
    let mut compared: BTreeMap<&str, u64> = BTreeMap::new();
    let mut gone = BTreeSet::new();
    let extra = |other: &mut Differences, from: u64, to: u64| {
        if only_some {
            return Ok(());
        }
        there.scan::<Page>((from + 1, 0), None, |n, _, p| {
            if n < to {
                other.add(
                    "page",
                    &format!("{}/{} #{n}", p.source, p.slug),
                    "extra".into(),
                );
            }
            Ok(n < to)
        })
    };
    let extra_fact = |other: &mut Differences, from: u64, to: u64| {
        if only_some {
            return Ok(());
        }
        there.scan::<Fact>((from + 1, 0), None, |n, _, _| {
            if n < to {
                other.add("fact", &format!("#{n}"), "extra".into());
            }
            Ok(n < to)
        })
    };
    for line in lines {
        match read(line)? {
            Line::Begin(_) => return bad("a line", "there is a first one already"),
            Line::Page(p) => {
                let p = p.ready()?;
                let id = p.id;
                extra(&mut other, last, id)?;
                last = id;
                gone.remove(&id);
                *compared.entry("pages").or_default() += 1;
                let Some(is) = there.whole_page(id)? else {
                    other.add("page", &p.name, "missing".into());
                    continue;
                };
                let (want, name) = (&p.whole, &p.name);
                let shown = now.read_page(&everywhere, id)?.is_some();
                let is_found = u32::try_from(id).is_ok_and(|n| found.contains(n));
                if want.page.is_private() && !is.page.is_private() {
                    marks.add("page", name, "its private mark is lost".into());
                } else if (shown || is_found) && !p.open {
                    marks.add("page", name, "others can read it here and not there".into());
                } else if !shown && p.open && want.page.deleted_at.is_none() && there.is_closed_with_another(id)? {
                    // There it only counts if the other page says that it's private in so many words. Here that one has the mark, whatever hid it.
                    stricter.add("page", name, "it's closed here with a page that it was made from".into());
                } else if !shown && p.open && want.page.deleted_at.is_none() {
                    marks.add("page", name, "others can read it there and not here".into());
                }
                if shown {
                    let read = now.read_body(&everywhere, id)?.unwrap_or_default();
                    let open =
                        want.body.open.clone().unwrap_or_else(|| {
                            (want.body.truth.clone(), want.body.timeline.clone())
                        });
                    // Another text with nothing taken out on either side is a difference, and is said below.
                    let only_text = want.body.open.is_none()
                        && is.body.open.is_none()
                        && (&want.body.truth, &want.body.timeline)
                            != (&is.body.truth, &is.body.timeline);
                    if (read.truth, read.timeline) != open && !only_text {
                        marks.add("page", name, "others don't get the same text of it".into());
                    }
                    for (n, v) in now.read_versions(&everywhere, id)? {
                        if want.versions.iter().any(|w| w.0 == n && w.1.is_private())
                            || !v.kept.is_null()
                        {
                            marks.add(
                                "version",
                                &format!("{name} #{n}"),
                                "its private mark is lost".into(),
                            );
                        }
                    }
                }
                filed.see(&p.filed, name);
                if let Some(Ok((file, said))) = &p.filed {
                    let row = there.get::<Page>(id, 0)?.unwrap_or_default();
                    let wrong = files.check(&row, file)?;
                    if let Some((is_mark, how)) = wrong {
                        let all = if is_mark { &mut marks } else { &mut other };
                        all.add("file", name, how.into());
                    }
                    let lost = there.said(id, &row.source, &said.content)?.unsaid();
                    if lost > 0 {
                        let how = json!({ "gone_with_the_first_change": lost });
                        other.add("rows that no file says", name, how);
                    }
                }
                other.row("page", name, &want.page, &is.page)?;
                other.row("body", name, &want.body, &is.body)?;
                let numbered =
                    |c: &[Chunk]| (0..).zip(c.iter().cloned()).collect::<Vec<(u64, Chunk)>>();
                other.rows(
                    "chunk",
                    name,
                    &numbered(&want.chunks),
                    &numbered(&is.chunks),
                )?;
                other.rows("version", name, &want.versions, &is.versions)?;
                other.rows("link", name, &want.links, &is.links)?;
                other.rows("timeline entry", name, &want.entries, &is.entries)?;
                other.rows("take", name, &want.takes, &is.takes)?;
                let page = u32::try_from(id).or_else(|e| bad(name, e))?;
                if brain.indexes.text().version(page).is_none() {
                    other.add("search index", name, "missing".into());
                }
                for column in begin.columns.keys() {
                    let all = p.vectors.get(column).map_or(&[][..], |v| v);
                    *compared.entry("embeddings").or_default() += all.len() as u64;
                    let all: Vec<_> = all.iter().map(|(n, o, v)| (*n, *o, v.as_slice())).collect();
                    let not_same = brain.indexes.column(column)?.others(page, &all)?;
                    if !not_same.is_empty() {
                        other.add("embedding", name, json!({ "other_chunks": not_same }));
                    }
                }
            }
            Line::Fact {
                id,
                fact: mut want,
                open,
            } => {
                extra_fact(&mut other, last_fact, id)?;
                last_fact = id;
                gone.remove(&id);
                *compared.entry("facts").or_default() += 1;
                let name = format!("#{id} {}/{}", want.source, want.subject);
                let Some(mut is) = there.whole_fact(id)? else {
                    other.add("fact", &name, "missing".into());
                    continue;
                };
                // The page's file doesn't say it, and it stays there anyway.
                is.in_file |= want.in_file;
                // Found by the store itself, from the name.
                if want.about == 0 {
                    want.about = is.about;
                }
                if want.is_private() && !is.is_private() {
                    marks.add("fact", &name, "its private mark is lost".into());
                } else if !open && now.read_fact(&everywhere, id)?.is_some() {
                    marks.add(
                        "fact",
                        &name,
                        "others can read it here and not there".into(),
                    );
                } else if open && now.read_fact(&everywhere, id)?.is_none() {
                    // Not a loss: this store also hides a fact for what it's about or made from.
                    stricter.add(
                        "fact",
                        &name,
                        "others can read it there and not here".into(),
                    );
                }
                other.row("fact", &name, &want, &is)?;
            }
            Line::Member(m) => {
                *compared.entry("members").or_default() += 1;
                other.row("member", &m.id, &Some(&m), &access.members.get(&m.id))?;
                members.insert(m.id);
            }
            Line::Source(s) => {
                has_a_name(&s)?;
                *compared.entry("sources").or_default() += 1;
                other.row(
                    "source",
                    &s.id,
                    &Some(&s),
                    &access.sources.iter().find(|x| x.id == s.id),
                )?;
                sources.insert(s.id);
            }
            Line::Settings(s) => settings = s,
            Line::Purged {
                source,
                content_hash,
            } => {
                *compared.entry("purged").or_default() += 1;
                if !there.is_purged(&source, &content_hash)? {
                    marks.add("purged page", &source, "it isn't refused here".into());
                }
            }
            Line::Withdrawn {
                source,
                subject,
                fingerprint,
            } => {
                *compared.entry("withdrawn").or_default() += 1;
                if !there.is_noted_withdrawn(&source, &subject, &fingerprint)? {
                    marks.add(
                        "withdrawn fact",
                        &format!("{source}/{subject}"),
                        "it isn't refused here".into(),
                    );
                }
            }
            Line::Gone { ids } => gone.extend(ids),
            Line::End {} => {
                ended = true;
                break;
            }
        }
    }
    if !ended {
        return Err(Error::Refused(
            "compare_cut_short: the other side stopped before the end, so nothing is proved".into(),
        ));
    }
    for id in gone {
        if there.get::<Page>(id, 0)?.is_some() || there.get::<Fact>(id, 0)?.is_some() {
            other.add("page or fact", &format!("#{id}"), "extra".into());
        }
    }
    for (source, texts) in &files.others {
        let how = json!({ "texts_in_git_that_no_file_has": texts });
        marks.add("repository", source, how);
    }
    for (source, path) in files.left() {
        other.add("file", &format!("{source}/{path}"), "extra".into());
    }
    extra(&mut other, last, u64::MAX)?;
    extra_fact(&mut other, last_fact, u64::MAX)?;
    for id in access.members.keys().filter(|id| !members.contains(*id)) {
        other.add("member", id, "extra".into());
    }
    for s in access.sources.iter().filter(|s| !sources.contains(&s.id)) {
        other.add("source", &s.id, "extra".into());
    }
    other.row("settings", "owner", &settings, &access.settings)?;
    let here = if only_some {
        Value::Null
    } else {
        json!(there.counted()?)
    };
    tell(
        out,
        &json!({ "compared": compared, "here": here, "files": filed, "private_marks": marks, "differences": other, "hidden_only_here": stricter }),
    )
}
