//! From files to pages, in a brain that follows Git. The same way for a save, for a commit, and for a rebuild from nothing.
//!
//! A file with a name of its own is a page. Of two files with one name, the one that was there first has it, and the other is noted as `Unread` until
//! it can have it. So is a file whose text can't be read. Its page, if there was one, stays as it was.

use crate::beside::Held;
use crate::change::{date_and_time, purged_text};
use crate::follow::{Commit, Content, File, Followed, Since};
use crate::rows::{Before, Older, Page, Saving, Unread};
use crate::store::{Reader, Result, STORE, Tables, WAITS, Writer, hex, key, refuse};
use gbrain_git::InGit;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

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
}
#[derive(Clone, Debug, Default)]
pub struct Text {
    pub content: Content,
    /// Lines that should be a fact or something else, and can't be read.
    pub skipped: Vec<String>,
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
}
/// How many older texts of a file are kept in mind, and for how many days.
const OLDER: (usize, u64) = (10, 7);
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
    pub saves: Vec<InGit>,
}

/// A file whose text was read already, so that nobody waits for that.
pub(crate) struct Read {
    pub path: String,
    slug: String,
    from: Option<String>,
    pub now: Option<std::result::Result<Text, String>>,
}
/// Something like a picture is no page and is left out.
pub(crate) fn read(pages: &dyn Pages, source: &str, files: &[OnDisk]) -> Vec<Read> {
    let one = |f: &OnDisk| {
        Some(Read {
            slug: pages.slug(&f.path)?,
            now: (f.bytes.as_ref()).and_then(|b| pages.read(source, &f.path, b).transpose()),
            path: f.path.clone(),
            from: f.from.clone(),
        })
    };
    files.iter().filter_map(one).collect()
}
fn days_ago() -> String {
    date_and_time(crate::engine::now().saturating_sub(OLDER.1 * 86_400))
}
pub(crate) fn on_disk(s: &Saving) -> Vec<OnDisk> {
    let one = |f: &gbrain_git::File| OnDisk {
        path: f.path.clone(),
        bytes: f.bytes.as_ref().map(|b| b.0.clone()),
        from: f.from.clone(),
        was: None,
    };
    let left = s.save.files.iter().filter_map(|f| f.from.clone());
    let left = left.map(|path| OnDisk {
        path,
        ..OnDisk::default()
    });
    s.save.files.iter().map(one).chain(left).collect()
}

impl<T: Tables> Reader<T> {
    /// Files of this source that should be pages and aren't, or not wholly.
    pub fn unread(&self, source: &str) -> Result<Vec<Unread>> {
        let mut all = self.children::<Unread>(STORE)?;
        all.retain(|(_, u)| u.source == source);
        all.sort_by(|a, b| a.1.path.cmp(&b.1.path));
        Ok(all.into_iter().map(|u| u.1).collect())
    }
    /// Whether this text was purged from the page of this file.
    pub fn was_purged(&self, now: &Content) -> Result<bool> {
        let (page, body) = (&now.page, &now.body);
        let all = purged_text(&self.names, page, &body.truth, &body.timeline);
        Ok(all.iter().any(|k| matches!(self.found(k), Ok(Some(_)))))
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
    /// Whether this save isn't in Git yet, and if so, whether it's held.
    pub(crate) fn waits_for_git(&self, id: &str) -> Result<Option<Option<Held>>> {
        Ok(self.found(&self.waits_key(id))?.map(Held::of))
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
        let read = read(pages, &s.source, &on_disk(s));
        let files = self.as_pages(&s.source, read, |_| lsn, !self.again)?;
        let mut purged = Vec::new();
        for path in &s.purges {
            if let Some(slug) = pages.slug(path)
                && let Some((page, _)) = self.r.page_from(&s.source, &slug, path)?
            {
                self.purge_page(page, lsn, at)?;
                purged.push(page);
            }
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
                    ..row.clone()
                };
                self.save_page(d.page, Some(&row), &new)?;
                is_private = false;
            }
            // Its text would go to Git.
            if is_private && !self.again && !s.private.contains(&row.path) {
                return refuse(format!("changed_meanwhile: {} is private by now", f.slug));
            }
            all.push(json!({ "page": d.page, "slug": f.slug }));
        }
        for id in &s.save.settles {
            self.lands(id)?;
        }
        if !s.save.files.is_empty() {
            self.note(&self.r.waits_key(&s.save.id), Held::number(None))?;
        }
        Ok(answer(all, purged))
    }

    /// Words that were purged and are saved again on purpose may come from Git too from now on.
    pub(crate) fn said_again(&mut self, now: &Content) -> Result<()> {
        let (page, body) = (&now.page, &now.body);
        let all = purged_text(&self.r.names, page, &body.truth, &body.timeline);
        all.iter().try_for_each(|k| self.unnote(k))
    }
    /// For one that was held when the store was lost.
    pub(crate) fn holds_again(&mut self, s: &Saving, why: Held) -> Result<()> {
        let lsn = self.applied()? + 1;
        self.count("applied", lsn)?;
        let hash = s.save.asked();
        let payload = asked(&self.r, &hash);
        let answer = json!({ "lsn": lsn, "source": s.source, "asked": hash, "answer": s.answer });
        self.answer(&s.save.id, &payload, lsn, &answer)?;
        self.holds(&s.save.id, why)
    }

    /// The save doesn't wait any more.
    pub(crate) fn lands(&mut self, id: &str) -> Result<()> {
        self.unnote(&self.r.waits_key(id))
    }
    /// It waits for somebody to settle it.
    pub(crate) fn holds(&mut self, id: &str, why: Held) -> Result<()> {
        self.note(&self.r.waits_key(id), Held::number(Some(why)))
    }

    /// Which page each file is. `save` is the number of the save it is from.
    fn as_pages(
        &mut self,
        source: &str,
        read: Vec<Read>,
        save: impl Fn(&str) -> u64,
        strict: bool,
    ) -> Result<Vec<File>> {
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
            if let Some(from) = &r.from
                && has[&r.slug] == r.path
                && matches!(r.now, Some(Ok(_)))
                && let Some(slug) = slug_of.get(from)
                && self.r.page_from(source, slug, from)?.is_some()
            {
                moved.insert(from.clone());
            }
        }
        for r in read {
            let at = self.r.id_of(&["unread", source, &r.path]);
            let unread = |w: &mut Self, partly: bool, why: String| {
                let row = Unread {
                    source: source.into(),
                    path: r.path.clone(),
                    slug: r.slug.clone(),
                    partly,
                    why,
                };
                w.put(STORE, at, &row)
            };
            let Some(now) = r.now else {
                self.drop_row::<Unread>(STORE, at)?;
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
                let why = format!("{} has the name {}", has[&r.slug], r.slug);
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
                        self.drop_row::<Unread>(STORE, at)?;
                    } else {
                        unread(self, true, text.skipped.join("\n"))?;
                    }
                    let mut now = text.content;
                    now.page.path.clone_from(&r.path);
                    let from = r.from.filter(|f| moved.contains(f));
                    out.push(File {
                        from: from.map(|f| slug_of[&f].clone()).filter(|f| *f != r.slug),
                        save: save(&r.path),
                        slug: r.slug,
                        now: Some(now),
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
        let commit = Commit {
            source: h.source.clone(),
            id: h.id.clone(),
            since: h.since.clone().map_or_else(
                || Since::Nothing(h.all.iter().filter_map(|p| pages.slug(p)).collect()),
                Since::Commit,
            ),
            at: h.at.clone(),
            files: self.as_pages(&h.source, read, save, false)?,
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
        for s in &h.saves {
            self.in_git(&h.source, s, lsn)?;
        }
        Ok(done)
    }
    fn in_git(&mut self, source: &str, s: &InGit, lsn: u64) -> Result<()> {
        self.lands(&s.id)?;
        let commit = Value::from(s.commit.clone());
        if self.r.was_answered(&s.id)? {
            self.add_to_answer(&s.id, "commit", commit)
        } else {
            let payload = asked(&self.r, &s.asked);
            self.answer(
                &s.id,
                &payload,
                lsn,
                &json!({ "commit": commit, "source": source, "asked": s.asked }),
            )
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
        self.put_files(source, &files, at, true, lsn)
    }
}

/// In the form in which the next request with the same number is compared.
pub(crate) fn asked<T: Tables>(r: &Reader<T>, hash: &str) -> String {
    hex(&r.names.hash(&["asked", hash]))
}
