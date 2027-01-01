//! From files to pages, in a brain that follows Git. The same way for a save, for a commit, and for a rebuild from nothing.
//!
//! A file with a name of its own is a page. Of two files with one name, the one that was there first has it, and the other is noted as `Unread` until
//! it can have it. So is a file whose text can't be read. Its page, if there was one, stays as it was.

use crate::beside::{self, AllWaiting, Held};
use crate::change::{date_and_time, purged_text, stay_private};
use crate::follow::{Commit, Content, File, Followed, Outcome, Since};
use crate::goes_along::Place;
use crate::load::row_num;
use crate::rows::{
    Before, Body, Chunk, Fact, Link, Loose, NewRow, Older, Page, Saving, TimelineEntry, Unread, Withdrawal,
};
use crate::store::{
    Called, Error, IDEMPOTENCY_CONFLICT, Reader, Result, STORE, Tables, WAITS, Writer, hex, key,
    refuse,
};
use crate::withdrawals::FOLDER;
use gbrain_git::{InGit, Save};
use redb::ReadableTable;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Reads files. The store doesn't know what they look like.
pub trait Pages: Send + Sync {
    /// The name of the page in this file. `None` if it's something else.
    fn slug(&self, path: &str) -> Option<String>;
    /// What it says, or why it can't be read. `None` if by what is in it, it's no page after all.
    fn read(
        &self,
        source: &str,
        path: &str,
        bytes: &[u8],
    ) -> std::result::Result<Option<Text>, String>;
    /// The same file with the mark that its page is private, or why it can't have one.
    fn marked_private(&self, _bytes: &[u8]) -> std::result::Result<Vec<u8>, String> {
        Err("nobody knows how to mark it".into())
    }
    /// Whether a file that is no page by its name says that it's private or for everybody, or why nobody can tell what it says.
    fn says_private(&self, _bytes: &[u8]) -> std::result::Result<Option<bool>, String> {
        Ok(None)
    }
    /// What others get of a page whose store keeps some claims private that its file calls open: the text without them, and the passages, links and
    /// timeline entries of that. Nobody else can tell where they are in it, so without this there is nothing.
    fn without(&self, _page: &Page, _body: &Body, _is_private: &dyn Fn(&str) -> bool) -> Shown {
        Shown::default()
    }
    /// What is withdrawn in this file. `None` if it's something else.
    fn withdrawal(
        &self,
        _source: &str,
        _path: &str,
        _bytes: &[u8],
    ) -> Option<std::result::Result<Withdrawal, String>> {
        None
    }
}
#[derive(Clone, Debug, Default)]
pub struct Text {
    pub content: Content,
    /// Lines that should be a fact or something else, and can't be read.
    pub skipped: Vec<String>,
    /// Facts that aren't for everybody who reads the page, by what they claim.
    pub private: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Shown {
    /// The two halves, as in `Body`.
    pub open: (String, String),
    pub chunks: Vec<Chunk>,
    pub links: Vec<(String, Link)>,
    pub entries: Vec<TimelineEntry>,
}

/// A page's text that commits have put into the file of another page.
#[derive(Clone, Debug)]
pub struct Went {
    pub from: String,
    pub to: String,
    /// The claims that its file called private.
    pub private: Vec<String>,
}

/// A file as Git has it, or will have it.
#[derive(Clone, Debug, Default)]
pub struct OnDisk {
    pub path: String,
    /// `None`: it's gone.
    pub bytes: Option<Vec<u8>>,
    /// Where it was before.
    pub from: Option<String>,
    /// The id of what it said in Git before this commit.
    pub was: Option<String>,
    /// The file it was moved from said in Git that it's private.
    pub was_private: bool,
    /// The page of `from` stays where it is, so this file is another page. It's as private as that one was in Git.
    pub is_apart: bool,
    /// When it was first and last changed, in seconds since 1970, as far as Git's commits or the save say. Otherwise it's from when it is read. A store that
    /// only goes on to a newer commit takes the time when it does so for the last.
    pub times: Option<(u64, u64)>,
}
/// How many older texts of a file are kept in mind, and for how many days.
const OLDER: (usize, u64) = (10, 7);
const HAS_THE_NAME: &str = " has the name ";
/// Its page is there with another text, and somebody said that the file counts.
const COUNTS: &str = "it counts, and it wasn't read yet";
/// What Git has since the commit that the store is at.
#[derive(Clone, Debug, Default)]
pub struct Head {
    pub source: String,
    pub id: String,
    /// `None`: `files` are what `read_files` hasn't been given yet, and `all` are the paths of all there are.
    pub since: Option<String>,
    pub all: Vec<String>,
    pub at: String,
    /// What changed, and also every file of a save in `saves` that waited here: somebody may have put back what it changed.
    pub files: Vec<OnDisk>,
    /// Files whose names aren't UTF-8, and whether they are there. They are only noted.
    pub odd: BTreeMap<String, bool>,
    pub saves: Vec<InGit>,
}

/// A file whose text was read already, so that nobody waits for that.
pub(crate) struct Read {
    pub path: String,
    slug: String,
    from: Option<String>,
    was_private: bool,
    is_apart: bool,
    pub now: Option<std::result::Result<Text, String>>,
    /// It isn't a page then. `Ok(None)`: it's gone.
    withdrawal: Option<std::result::Result<Option<Withdrawal>, String>>,
}
/// Something like a picture is no page and is left out.
pub(crate) fn read(pages: &dyn Pages, source: &str, files: &[OnDisk]) -> Vec<Read> {
    let one = |f: &OnDisk| {
        let withdrawal = match &f.bytes {
            Some(b) => pages.withdrawal(source, &f.path, b).map(|w| w.map(Some)),
            None => f.path.starts_with(FOLDER).then_some(Ok(None)),
        };
        if withdrawal.is_some() {
            return Some(Read {
                path: f.path.clone(),
                slug: String::new(),
                from: None,
                was_private: false,
                is_apart: false,
                now: None,
                withdrawal,
            });
        }
        Some(Read {
            withdrawal,
            slug: pages.slug(&f.path)?,
            now: (f.bytes.as_ref()).and_then(|b| {
                let mut now = pages.read(source, &f.path, b).transpose();
                if let (Some(Ok(t)), Some((first, last))) = (&mut now, f.times) {
                    t.content.page.created_at = date_and_time(first);
                    t.content.page.updated_at = date_and_time(last);
                }
                now
            }),
            path: f.path.clone(),
            from: f.from.clone(),
            was_private: f.was_private,
            is_apart: f.is_apart,
        })
    };
    files.iter().filter_map(one).collect()
}
/// What a pull brings is new to whoever asks what has changed here, however old its commits are. Asked once nobody else can write, so that nothing older comes
/// after it.
pub(crate) fn come_now(read: &mut [Read]) {
    let now = date_and_time(crate::engine::now());
    for t in read.iter_mut().filter_map(|r| r.now.as_mut()?.as_mut().ok()) {
        t.content.page.updated_at.clone_from(&now);
    }
}
fn days_ago() -> String {
    date_and_time(crate::engine::now().saturating_sub(OLDER.1 * 86_400))
}
pub(crate) fn on_disk(s: &Saving) -> Vec<OnDisk> {
    let one = |f: &gbrain_git::File| OnDisk {
        path: f.path.clone(),
        bytes: f.bytes.as_ref().map(|b| b.0.clone()),
        from: f.from.clone(),
        times: (s.save.at != 0).then_some((s.save.at, s.save.at)),
        ..OnDisk::default()
    };
    let left = s.save.files.iter().filter_map(|f| f.from.clone());
    let left = left.map(|path| OnDisk {
        path,
        ..OnDisk::default()
    });
    s.save.files.iter().map(one).chain(left).collect()
}

impl Saving {
    /// One that only brings these files to Git.
    pub fn new(source: &str, save: Save) -> Self {
        Self {
            source: source.into(),
            save,
            opens: Vec::new(),
            private: Vec::new(),
            beside: Vec::new(),
            undone: false,
            restores: false,
            answer: Value::Null,
            purges: Vec::new(),
            purged: Vec::new(),
            moved_from: None,
            after: String::new(),
            frees: Vec::new(),
            apart_from: String::new(),
            loose: None,
        }
    }
}

impl<T: Tables> Reader<T> {
    /// Files of this source that should be pages and aren't, or not wholly.
    pub fn unread(&self, source: &str) -> Result<Vec<Unread>> {
        let mut all = self.children::<Unread>(STORE)?;
        all.retain(|(_, u)| u.source == source);
        all.sort_by(|a, b| a.1.path.cmp(&b.1.path));
        Ok(all.into_iter().map(|u| u.1).collect())
    }
    /// Files that aren't pages because another one had the name, which nobody has any more, and those that count and weren't read yet.
    pub fn can_be_read_now(&self, source: &str) -> Result<Vec<String>> {
        let mut out = Vec::new();
        for u in self.unread(source)? {
            if u.why == COUNTS
                || u.why.contains(HAS_THE_NAME) && self.page_at(source, &u.slug)?.is_none()
            {
                out.push(u.path);
            }
        }
        Ok(out)
    }
    /// What a purge notes of this text.
    pub fn prints(&self, now: &Content) -> Vec<Vec<u8>> {
        let (page, body) = (&now.page, &now.body);
        purged_text(&self.names, page, &body.truth, &body.timeline)
    }
    /// Whether this text was purged from the page of this file.
    pub fn was_purged(&self, now: &Content) -> Result<bool> {
        Ok(!self.purged_as(&now.page, &now.body)?.is_empty())
    }
    /// The ids of what this file said in Git before the saves of the last days, the newest first.
    pub fn before(&self, source: &str, path: &str) -> Result<Vec<String>> {
        let row = self.get::<Before>(STORE, self.id_of(&["before", source, path]))?;
        let texts = row.map_or_else(Vec::new, |b| b.texts);
        Ok(texts
            .into_iter()
            .filter(|t| t.at > days_ago())
            .map(|t| t.id)
            .collect())
    }
    /// The live page that is from this file.
    pub fn page_from(&self, source: &str, slug: &str, path: &str) -> Result<Option<(u64, Page)>> {
        let page = self.page_at(source, slug)?;
        let row = page.map_or(Ok(None), |p| self.get::<Page>(p, 0))?;
        Ok(page.zip(row).filter(|(_, r)| r.path == path))
    }
    /// The fact that this row is, and when it began, or that of the earlier row that says the same.
    fn fact_in_row(
        &self,
        source: &str,
        by: &NewRow,
        pages: &dyn Pages,
    ) -> Result<Option<(u64, String)>> {
        let page = pages.slug(&by.path).map(|slug| self.page_from(source, &slug, &by.path));
        let Some((page, _)) = page.transpose()?.flatten() else {
            return Ok(None);
        };
        let mut same = None;
        for id in self.facts_of(page)? {
            let Some(f) = self.get::<Fact>(id, 0)?.filter(|f| f.page == page && f.in_file) else {
                continue;
            };
            match row_num(&f.kept) {
                Some(row) if row == by.row => return Ok(Some((id, f.valid_from))),
                Some(row) if row == by.same => same = Some((id, f.valid_from)),
                _ => (),
            }
        }
        Ok(same)
    }
    /// Takes out those that Git has by now, and says of the others whether they are held. Every private page is one of them, so all that the store knows of
    /// is read in one go and not one by one.
    pub(crate) fn still_wait(&self, all: &mut AllWaiting) -> Result<()> {
        let mut known = HashMap::new();
        for item in self.t.lookup().range(&[WAITS][..]..&[WAITS + 1][..])? {
            let (k, held) = item?;
            known.insert(k.value().to_vec(), Held::of(held.value()));
        }
        all.retain(|_, w| match known.get(&self.waits_key(&w.saving.save.id)) {
            Some(held) => {
                w.held = *held;
                true
            }
            None => false,
        });
        Ok(())
    }
    fn waits_key(&self, id: &str) -> Vec<u8> {
        key(WAITS, &[&self.names.hash(&["waits", id])])
    }
}

impl Writer<'_> {
    /// One save: `save`, `opens` and `purges` together. What can't be read or has another file's name is refused, but not in a save that was confirmed
    /// before: that one is noted.
    pub(crate) fn save_files(
        &mut self,
        s: &Saving,
        pages: &dyn Pages,
        lsn: u64,
        at: u64,
    ) -> Result<Value> {
        let answer = |pages: Vec<Value>, purged: Vec<u64>| {
            let (source, asked) = (&s.source, s.save.asked());
            json!({ "lsn": lsn, "pages": pages, "purged": purged, "source": source, "asked": asked, "answer": s.answer })
        };
        if s.undone {
            self.holds(&s.save.id, Held::Undone)?;
            return Ok(answer(Vec::new(), Vec::new()));
        }
        // Written again it was asked for before, and the first of the two may be in Git by now.
        if !s.after.is_empty() && !self.again && !self.r.was_answered(&s.after)? {
            return refuse("not_moved: the page didn't get into the other source");
        }
        if !s.after.is_empty() {
            for path in &s.opens {
                self.leaves(&s.source, path, None, pages, lsn)?;
            }
        }
        let read = read(pages, &s.source, &on_disk(s));
        let mut files = self.as_pages(&s.source, read, |_| lsn, !self.again)?;
        if let Some((source, path)) = &s.moved_from {
            let was = pages.slug(path).map(|slug| self.r.page_from(source, &slug, path));
            let made = was.transpose()?.flatten().map(|(_, p)| p.created_at);
            let new = s.save.files.first().map(|f| &*f.path).unwrap_or_default();
            let new_slug = pages.slug(new);
            let to = new_slug.as_ref().map(|slug| Place {
                source: &s.source,
                slug,
                path: new,
                is_private: files
                    .iter()
                    .any(|f| f.now.as_ref().is_some_and(|n| n.page.is_private())),
                says: (files.iter().find(|f| f.slug == *slug)).and_then(|f| f.now.as_ref()),
                is_back: false,
            });
            let page = self.leaves(source, path, to, pages, lsn)?;
            if page == 0 && !self.again {
                return refuse(format!("changed_meanwhile: {path}"));
            }
            for f in &mut files {
                f.number = page;
                if let (Some(now), Some(made)) = (&mut f.now, &made) {
                    now.page.created_at.clone_from(made);
                }
            }
            let is_private = |f: &&File| f.now.as_ref().is_some_and(|n| n.page.is_private());
            if let Some(slug) = pages.slug(path) {
                for f in files.iter().filter(is_private) {
                    self.private_texts_go((source, &slug), (&s.source, &f.slug))?;
                }
            }
        }
        if s.restores {
            for f in &mut files {
                f.number = self.r.copied_and_deleted(&s.source, &f.slug)?;
            }
        }
        let mut purged = Vec::new();
        for path in &s.purges {
            let Some(slug) = pages.slug(path) else {
                continue;
            };
            for (page, how) in self.r.called(&s.source, &slug)? {
                let row = self.r.get::<Page>(page, 0)?;
                if how != Called::Also && row.is_some_and(|r| r.path == *path) {
                    self.purge_page(page, lsn, at)?;
                    purged.push(page);
                }
            }
        }
        for k in &s.purged {
            self.note(k, lsn)?;
        }
        for now in files.iter().filter_map(|f| f.now.as_ref()) {
            self.said_again(now)?;
        }
        let done = self.put_files(&s.source, &files, &date_and_time(at), false, lsn)?;
        let mut all = Vec::new();
        for (f, d) in files.iter().zip(&done).filter(|(_, d)| d.page != 0) {
            let row = self.loaded(d.page)?;
            let mut is_private = row.is_private();
            if let Some(now) = f
                .now
                .as_ref()
                .filter(|_| is_private && s.opens.contains(&row.path))
            {
                if now.page.is_private() {
                    return refuse(format!("still_marked: {} says it's private", f.slug));
                }
                // Only now, so the version before stays private.
                let new = Page {
                    frontmatter: now.page.frontmatter.clone(),
                    opened: lsn,
                    ..row.clone()
                };
                self.save_page(d.page, Some(&row), &new)?;
                self.hide_kept(d.page, lsn)?;
                is_private = false;
            }
            // Its text would go to Git.
            if is_private && !self.again && !s.private.contains(&row.path) {
                return refuse(format!("changed_meanwhile: {} is private by now", f.slug));
            }
            all.push(json!({ "page": d.page, "slug": f.slug }));
        }
        if let Some(loose) = &s.loose {
            self.end_loose(&s.source, loose, pages, &date_and_time(at), lsn)?;
        }
        for id in &s.save.settles {
            self.lands(id)?;
        }
        if !s.save.files.is_empty() {
            self.note(&self.r.waits_key(&s.save.id), Held::number(None))?;
        }
        Ok(answer(all, purged))
    }

    /// Once the save's files are read, so the row that takes their place is there.
    fn end_loose(
        &mut self,
        source: &str,
        loose: &Loose,
        pages: &dyn Pages,
        at: &str,
        lsn: u64,
    ) -> Result<()> {
        let quicker = |what: &str| refuse(format!("changed_meanwhile: {what}"));
        let by = match &loose.by {
            None => None,
            Some(by) => match self.r.fact_in_row(source, by, pages)? {
                // Somebody forgot the same words meanwhile. Without what takes its place, nothing ends.
                None if !self.again => return quicker(&by.path),
                None => return Ok(()),
                by => by,
            },
        };
        for id in &loose.facts {
            let Some(by) = &by else {
                self.drop_fact(*id)?;
                continue;
            };
            // The page's file says it now, and it's still the same fact.
            if by.0 == *id {
                continue;
            }
            match self.believed(*id) {
                // Somebody was quicker.
                Err(Error::Refused(_)) if !self.again => return quicker(&format!("fact {id}")),
                Err(Error::Refused(_)) => {}
                Err(e) => return Err(e),
                Ok(_) => drop(self.end_fact_alone(*id, (by.0, &by.1), at, lsn)?),
            }
        }
        Ok(())
    }

    /// The page of this file is in another source from now on. Gives its number, or 0 if there is none.
    fn leaves(
        &mut self,
        source: &str,
        path: &str,
        to: Option<Place>,
        pages: &dyn Pages,
        lsn: u64,
    ) -> Result<u64> {
        let Some(slug) = pages.slug(path) else {
            return Ok(0);
        };
        self.read_again(source, path)?;
        let Some((page, row)) = self.r.page_from(source, &slug, path)? else {
            return Ok(0);
        };
        match to {
            Some(to) if self.r.is_from_a_copy(page, &row)? => {
                self.goes_along(page, &row, to, lsn)?
            }
            _ => self.take_out(page, &row, true)?,
        }
        Ok(page)
    }
    /// Git didn't take the move. The page's file is back, and what the file doesn't say goes back to it.
    pub(crate) fn comes_back(&mut self, s: &Saving, pages: &dyn Pages, lsn: u64) -> Result<()> {
        let (Some((source, path)), Some(file)) = (&s.moved_from, s.save.files.first()) else {
            return Ok(());
        };
        let (Some(slug), Some(now)) = (pages.slug(path), pages.slug(&file.path)) else {
            return Ok(());
        };
        let there = self.r.page_from(&s.source, &now, &file.path)?;
        if let Some((page, row)) = there
            && self.r.is_from_a_copy(page, &row)?
            && self.r.page_at(source, &slug)?.is_none()
        {
            let to = Place {
                source,
                slug: &slug,
                path,
                is_private: false,
                says: None,
                is_back: true,
            };
            self.goes_along(page, &row, to, lsn)?;
        }
        Ok(())
    }
    /// Words that were purged and are saved again on purpose may come from Git too from now on.
    pub(crate) fn said_again(&mut self, now: &Content) -> Result<()> {
        let all = self.r.purged_as(&now.page, &now.body)?;
        all.iter().try_for_each(|k| self.unnote(k))
    }
    /// For one that was held when the store was lost.
    pub(crate) fn holds_again(&mut self, s: &Saving, why: Held) -> Result<()> {
        self.answers_again(s)?;
        self.holds(&s.save.id, why)
    }
    /// For one that had nothing for Git. What it did to a page is done: one of that name in Git is newer.
    pub(crate) fn answers_again(&mut self, s: &Saving) -> Result<()> {
        let lsn = self.applied()? + 1;
        self.count("applied", lsn)?;
        let hash = s.save.asked();
        let payload = asked(&self.r, &hash);
        let answer = json!({ "lsn": lsn, "source": s.source, "asked": hash, "answer": s.answer });
        s.purged.iter().try_for_each(|k| self.note(k, lsn))?;
        self.answer(&s.save.id, &payload, lsn, &answer)
    }

    /// For one that was never asked for here.
    pub(crate) fn waits_for_git_as(&mut self, id: &str) -> Result<()> {
        self.note(&self.r.waits_key(id), Held::number(None))
    }
    /// The save doesn't wait any more.
    pub(crate) fn lands(&mut self, id: &str) -> Result<()> {
        self.unnote(&self.r.waits_key(id))
    }
    /// It waits for somebody to settle it.
    pub(crate) fn holds(&mut self, id: &str, why: Held) -> Result<()> {
        self.only_here()?;
        self.note(&self.r.waits_key(id), Held::number(Some(why)))
    }
    /// The pages that have this save are as Git says from now on.
    pub(crate) fn not_waited_for(&mut self, s: &Saving, number: u64) -> Result<()> {
        let Some(pages) = self.pages.clone() else {
            return Ok(());
        };
        for slug in beside::paths(s).filter_map(|p| pages.slug(p)) {
            for (id, _) in self.r.called(&s.source, &slug)? {
                let old = self.loaded(id)?;
                if old.waits == number {
                    let new = Page {
                        waits: 0,
                        ..old.clone()
                    };
                    self.save_page(id, Some(&old), &new)?;
                }
            }
        }
        Ok(())
    }
    /// A commit gave so many files another name that nobody looks at each: from there, to here. Their pages are made anew, and know that.
    /// `closed`: those that are private in Git.
    pub(crate) fn will_be_called(
        &mut self,
        source: &str,
        all: &[(String, String)],
        closed: &BTreeSet<String>,
    ) -> Result<()> {
        for (from, to) in all {
            if self.r.page_at(source, to)?.is_none() {
                if closed.contains(from) || self.r.is_private_name(source, from)? {
                    self.stays_private(source, to)?;
                }
                self.has_names_of(source, to, from)?;
            }
        }
        self.only_here()
    }

    /// Which page each file is. `save` is the number of the save it is from. What the files withdraw is gone after this.
    fn as_pages(
        &mut self,
        source: &str,
        mut read: Vec<Read>,
        save: impl Fn(&str) -> u64,
        strict: bool,
    ) -> Result<Vec<File>> {
        for r in read.extract_if(.., |r| r.withdrawal.is_some()) {
            match r.withdrawal {
                Some(Err(why)) if strict => {
                    return refuse(format!("unreadable: {}: {why}", r.path));
                }
                Some(Err(why)) => self.unread(source, &r.path, "", false, why)?,
                Some(Ok(w)) => {
                    self.read_again(source, &r.path)?;
                    match w {
                        Some(w) => self.withdrawn_in_file(&w)?,
                        // A later save of it may wait.
                        None if save(&r.path) < 2 => {
                            self.not_withdrawn_in_file(source, &r.path)?;
                        }
                        None => {}
                    }
                }
                None => {}
            }
        }
        let gone: BTreeSet<String> = read
            .iter()
            .filter(|r| r.now.is_none())
            .map(|r| r.path.clone())
            .collect();
        // Who has each name after this.
        let mut has = BTreeMap::<String, String>::new();
        for r in &read {
            let page = self.r.page_at(source, &r.slug)?;
            let row = page.map_or(Ok(None), |p| self.r.get::<Page>(p, 0))?;
            let stays = row.filter(|p| !p.path.is_empty() && !gone.contains(&p.path));
            if let Some(p) = stays {
                has.insert(r.slug.clone(), p.path);
            } else if r.now.is_some() {
                has.entry(r.slug.clone()).or_insert_with(|| r.path.clone());
            }
        }
        let slug_of: BTreeMap<String, String> = read
            .iter()
            .map(|r| (r.path.clone(), r.slug.clone()))
            .collect();
        let mut out = Vec::new();
        let mut moved = BTreeSet::new();
        for r in read.iter().filter(|r| r.now.is_some()) {
            let Some((from, slug)) = r.from.as_ref().and_then(|f| slug_of.get_key_value(f)) else {
                continue;
            };
            // Without its mark, or from a page that the store has in another way, it's as private as it was.
            if !strict
                && r.slug != *slug
                && (r.was_private || self.r.is_private_name(source, slug)?)
                && self.r.page_at(source, &r.slug)?.is_none()
            {
                self.stays_private(source, &r.slug)?;
                self.only_here()?;
            }
            if !strict && let Some(Ok(t)) = &r.now {
                let was = Page {
                    slug: slug.clone(),
                    ..t.content.page.clone()
                };
                if !self.r.purged_as(&was, &t.content.body)?.is_empty() {
                    for k in self.r.prints(&t.content) {
                        self.note_once(&k, 1)?;
                    }
                    let (page, body) = (&t.content.page, &t.content.body);
                    self.said_in_private(source, &r.slug, page, body)?;
                    self.only_here()?;
                }
            }
            // A page with a newer save has that name, and this one's file is only gone.
            let there = self.r.page_at(source, &r.slug)?;
            let there = there.map_or(Ok(None), |p| self.r.get::<Page>(p, 0))?;
            let has_newer = there.is_some_and(|p| p.path != *from && p.waits > save(&r.path));
            if !r.is_apart
                && has[&r.slug] == r.path
                && matches!(r.now, Some(Ok(_)))
                && (save(&r.path) == 0 || !has_newer)
                && self.r.page_from(source, slug, from)?.is_some()
            {
                moved.insert(from.clone());
            }
        }
        for r in read {
            let unread = |w: &mut Self, partly: bool, why: String| {
                w.unread(source, &r.path, &r.slug, partly, why)
            };
            let Some(now) = r.now else {
                self.read_again(source, &r.path)?;
                // If another file has the name now, its page goes on.
                let was = self.r.page_from(source, &r.slug, &r.path)?;
                if was.is_some() && !moved.contains(&r.path) && !has.contains_key(&r.slug) {
                    out.push(File {
                        save: save(&r.path),
                        slug: r.slug,
                        ..File::default()
                    });
                }
                continue;
            };
            if has[&r.slug] != r.path {
                let why = format!("{}{HAS_THE_NAME}{}", has[&r.slug], r.slug);
                if strict {
                    return refuse(format!("name_taken: {why}"));
                }
                unread(self, false, why)?;
                continue;
            }
            match now {
                Err(why) if strict => return refuse(format!("unreadable: {}: {why}", r.path)),
                Err(why) => unread(self, false, why)?,
                Ok(text) => {
                    if text.skipped.is_empty() {
                        self.read_again(source, &r.path)?;
                    } else {
                        unread(self, true, text.skipped.join("\n"))?;
                    }
                    let mut now = text.content;
                    now.page.path.clone_from(&r.path);
                    if self.access.is_closed(source, &r.slug) {
                        stay_private(&mut now.page);
                    }
                    let from = r.from.filter(|f| moved.contains(f));
                    out.push(File {
                        from: from.map(|f| slug_of[&f].clone()).filter(|f| *f != r.slug),
                        save: save(&r.path),
                        slug: r.slug,
                        now: Some(now),
                        number: 0,
                    });
                }
            }
        }
        // It's the page's own file that says where it goes.
        let names: BTreeSet<String> = out
            .iter()
            .filter(|f| f.now.is_some())
            .map(|f| f.slug.clone())
            .collect();
        out.retain(|f| f.now.is_some() || !names.contains(&f.slug));
        Ok(out)
    }

    pub(crate) fn follow_head(
        &mut self,
        h: &Head,
        read: Vec<Read>,
        save: impl Fn(&str) -> u64,
        pages: &dyn Pages,
        lsn: u64,
    ) -> Result<Option<Vec<Followed>>> {
        if self.r.followed(&h.source)?.as_ref() == Some(&h.id) {
            return Ok(None);
        }
        let saved = h.files.iter().filter(|f| save(&f.path) > 1);
        let olds: Vec<_> = saved
            .filter_map(|f| Some((f.path.clone(), f.was.clone()?)))
            .collect();
        self.takes_the_place(&h.source, &read, &save, lsn)?;
        let files = self.as_pages(&h.source, read, save, false)?;
        let names = file_names(&files);
        let commit = Commit {
            source: h.source.clone(),
            id: h.id.clone(),
            since: h.since.clone().map_or_else(
                || Since::Nothing(h.all.iter().filter_map(|p| pages.slug(p)).collect()),
                Since::Commit,
            ),
            at: h.at.clone(),
            files,
            answers: Vec::new(),
        };
        let done = self.follow(&commit, lsn)?;
        for (path, id) in olds {
            let row = self.r.id_of(&["before", &h.source, &path]);
            let mut it = self.r.get::<Before>(STORE, row)?.unwrap_or_default();
            it.texts.insert(
                0,
                Older {
                    id,
                    at: h.at.clone(),
                },
            );
            it.texts.retain(|t| t.at > days_ago());
            it.texts.truncate(OLDER.0);
            (it.source, it.path) = (h.source.clone(), path);
            self.put(STORE, row, &it)?;
        }
        if h.since.is_none() {
            // Nobody said which files have gone.
            let all: BTreeSet<&String> = h.all.iter().collect();
            for (at, u) in self.r.children::<Unread>(STORE)? {
                if u.source == h.source && !all.contains(&u.path) {
                    self.drop_row::<Unread>(STORE, at)?;
                }
            }
        }
        self.not_taken_over(&h.source, &names, done.as_deref().unwrap_or_default())?;
        for (path, is_there) in &h.odd {
            if *is_there {
                self.unread(&h.source, path, "", false, "its name isn't UTF-8".into())?;
            } else {
                self.read_again(&h.source, path)?;
            }
        }
        for s in &h.saves {
            self.in_git(&h.source, s, lsn)?;
        }
        Ok(done)
    }
    fn in_git(&mut self, source: &str, s: &InGit, lsn: u64) -> Result<()> {
        let payload = asked(&self.r, &s.asked);
        match self.answered(&s.id, &payload) {
            // Another one of this name, from elsewhere.
            Err(Error::Refused(why)) if why == IDEMPOTENCY_CONFLICT => Ok(()),
            Err(Error::Refused(_)) => self.lands(&s.id),
            Err(e) => Err(e),
            Ok(Some(_)) => {
                self.lands(&s.id)?;
                self.add_to_answer(&s.id, "commit", s.commit.clone().into())
            }
            Ok(None) => {
                // One that came with a copy waits though nobody asked for it here. Left waiting, it would be committed again over whatever was saved since.
                self.lands(&s.id)?;
                let answer = json!({ "commit": s.commit, "source": source, "asked": s.asked });
                self.answer(&s.id, &payload, lsn, &answer)
            }
        }
    }
    pub(crate) fn read_files(
        &mut self,
        source: &str,
        read: Vec<Read>,
        save: impl Fn(&str) -> u64,
        at: &str,
        lsn: u64,
    ) -> Result<Vec<Followed>> {
        let files = self.as_pages(source, read, save, false)?;
        let done = self.put_files(source, &files, at, true, lsn)?;
        self.not_taken_over(source, &file_names(&files), &done)?;
        Ok(done)
    }
    /// Somebody put the file of a private page over the one of an open page, and Git has the private page in another way than the store, or the store
    /// doesn't have it. So the open page isn't open any more.
    fn takes_the_place(
        &mut self,
        source: &str,
        read: &[Read],
        save: impl Fn(&str) -> u64,
        lsn: u64,
    ) -> Result<()> {
        for r in read.iter().filter(|r| r.now.is_some()) {
            let Some(path) = &r.from else {
                continue;
            };
            let Some(from) = self.pages.as_ref().and_then(|p| p.slug(path)) else {
                continue;
            };
            let Some(over) = self.r.page_at(source, &r.slug)?.filter(|_| from != r.slug) else {
                continue;
            };
            let page = self.r.page_at(source, &from)?;
            let page = page.map_or(Ok(None), |p| self.r.get::<Page>(p, 0))?;
            let old = self.loaded(over)?;
            // A save has moved its page there, and said whether it's private.
            let was_it = old.other_names.iter().any(|n| n.slug == from);
            if save(&r.path) > 1 && page.is_none() && was_it {
                continue;
            }
            // The save that opened it waits, so what Git has isn't open.
            let is_opened = page.as_ref().is_some_and(|p| p.waits > save(path)) && r.was_private;
            // As in `as_pages`. A newer save that waits keeps its page there, and Git's text comes to that one once the save is held.
            let goes_along = !r.is_apart
                && matches!(r.now, Some(Ok(_)))
                && !is_opened
                && old.waits <= save(&r.path)
                && page.map_or(Ok(false), |p| self.r.stays_out(&p).map(|out| !out))?;
            let is_private = r.was_private || self.r.is_private_name(source, &from)?;
            if !goes_along && is_private && !old.is_private() {
                self.closes(source, &r.slug, lsn)?;
            }
        }
        Ok(())
    }
    /// The page of this name is private from now on, or whichever gets that name.
    pub(crate) fn closes(&mut self, source: &str, slug: &str, lsn: u64) -> Result<()> {
        if let Some(id) = self.r.page_at(source, slug)? {
            let old = self.loaded(id)?;
            let mut new = Page {
                updated_lsn: lsn,
                ..old.clone()
            };
            stay_private(&mut new);
            self.save_page(id, Some(&old), &new)?;
        } else {
            self.stays_private(source, slug)?;
        }
        self.only_here()
    }
    /// Notes the files that Git has in another way than the store wants them, so that somebody hears of it.
    fn not_taken_over(
        &mut self,
        source: &str,
        files: &[(String, String)],
        done: &[Followed],
    ) -> Result<()> {
        for ((path, slug), d) in files.iter().zip(done) {
            let (partly, why) = match d.outcome {
                Outcome::WasPurged => (false, "its text was purged here"),
                Outcome::StaysPrivate => (true, STAYS_PRIVATE),
                _ => continue,
            };
            let at = self.r.id_of(&["unread", source, path]);
            let had = self.r.get::<Unread>(STORE, at)?.map(|u| u.why);
            let why: Vec<String> = had.into_iter().chain([why.into()]).collect();
            self.unread(source, path, slug, partly, why.join("\n"))?;
        }
        Ok(())
    }
    /// What this file says is read by the next round, whatever its page says now.
    pub fn file_counts(&mut self, source: &str, path: &str, slug: &str) -> Result<()> {
        self.unread(source, path, slug, false, COUNTS.into())
    }
    fn unread(
        &mut self,
        source: &str,
        path: &str,
        slug: &str,
        partly: bool,
        why: String,
    ) -> Result<()> {
        let row = Unread {
            source: source.into(),
            path: path.into(),
            slug: slug.into(),
            partly,
            why,
        };
        self.put(STORE, self.r.id_of(&["unread", source, path]), &row)
    }
    /// The page of this file is open by now. Gives whether only the store had said that it's private.
    pub(crate) fn stays_no_more(&mut self, source: &str, path: &str) -> Result<bool> {
        let at = self.r.id_of(&["unread", source, path]);
        let Some(u) = self.r.get::<Unread>(STORE, at)? else {
            return Ok(false);
        };
        let why: Vec<&str> = u.why.split('\n').filter(|w| *w != STAYS_PRIVATE).collect();
        if why.is_empty() {
            self.read_again(source, path)?;
            return Ok(true);
        }
        let why = why.join("\n");
        let did = why != u.why;
        self.put(STORE, at, &Unread { why, ..u })?;
        Ok(did)
    }
    pub(crate) fn read_again(&mut self, source: &str, path: &str) -> Result<()> {
        let at = self.r.id_of(&["unread", source, path]);
        self.drop_row::<Unread>(STORE, at).map(|_| ())
    }
}

const STAYS_PRIVATE: &str = "it says no more that it's private, and the page stays private";
/// Path and name of each that is there.
fn file_names(files: &[File]) -> Vec<(String, String)> {
    let path = |f: &File| f.now.as_ref().map(|n| n.page.path.clone());
    let one = |f: &File| (path(f).unwrap_or_default(), f.slug.clone());
    files.iter().map(one).collect()
}
/// In the form in which the next request with the same number is compared.
pub(crate) fn asked<T: Tables>(r: &Reader<T>, hash: &str) -> String {
    hex(&r.names.hash(&["asked", hash]))
}
