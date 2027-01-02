//! A page goes from one source to another, which has a repository of its own. It's one save for everybody who reads, and two in Git: the page is in its
//! new source first, and then it goes from the old one. That one's history keeps its text.

use crate::{Inner, Known, names, newest_save, refuse};
use gbrain_git::{Base, Bytes, File, Save, hash};
use gbrain_records::access::{Access, Caller};
use gbrain_records::files::Text;
use gbrain_records::rows::{Body, Saving};
use gbrain_records::store::{Error, Result};
use serde_json::Value;
use std::collections::BTreeSet;

/// Which page, and where it goes.
#[derive(Clone, Debug, PartialEq)]
pub struct Move {
    /// Whoever asks for it. Of a page that he may not read, he hears that there is none.
    pub by: Caller,
    pub from: String,
    pub path: String,
    pub to: String,
    pub new_path: String,
    /// It's private, and everybody who is in may read it from now on. Whoever owns it says so. Its text can't be marked private then.
    pub opens: bool,
    /// What the page's file said when he asked. If it says something else now, nothing is moved.
    pub seen: Option<Vec<u8>>,
}

/// Why the old file goes, as its commit says it.
fn why(path: &str) -> String {
    format!("{path} is in another source now")
}
/// The save that took this file to another source, if a commit with this message has it. Everything that waits goes into one commit, so it can have
/// deleted other pages as well. Each save has a line there, with its reason if there are several. That of a single one is the first line.
fn takes_out<'a>(message: &'a str, path: &str) -> Option<&'a str> {
    let why = why(path);
    let alone = message.lines().next() == Some(&*why);
    let end = format!(": {}", why.replace(['<', '>'], " "));
    let mut lines = message.lines().filter(|l| alone || l.ends_with(&end));
    lines.find_map(|l| {
        let id = l.strip_prefix("Gbrain-Save: ")?.split(' ').next()?;
        id.strip_suffix(":out")
    })
}

impl Inner {
    /// Whether this file is gone because its page went to another source, under this name or one that somebody gave the file later in Git. Then it isn't a
    /// deleted page of this source, and what `last` says of it is for nobody here.
    pub fn went_elsewhere(&self, source: &str, path: &str) -> Result<bool> {
        let s = self.source(source)?;
        let (mut path, mut asked) = (path.to_string(), BTreeSet::new());
        loop {
            let at = self.followed(source)?;
            let waits = self.engine.look(|all| {
                let (_, w, bytes) = newest_save(all, source, &path)?;
                Some(bytes.is_none() && !w.saving.after.is_empty())
            });
            if let Some(went) = waits {
                return Ok(went);
            }
            // A save can have gone to Git in between, and would be in neither.
            if self.followed(source)? != at {
                continue;
            }
            let Some(at) = at.filter(|_| asked.insert(path.clone())) else {
                return Ok(false);
            };
            if s.repo.read_all(&at, std::slice::from_ref(&path))?[0].is_some() {
                return Ok(false);
            }
            let Some(gone) = s.repo.gone(&at, &path)? else {
                return Ok(false);
            };
            if let Some(id) = takes_out(&s.repo.message(&gone)?, &path) {
                // A brain that was made again from an older backup can have it nowhere else. Then this history is all that's left of it.
                return Ok(self.known(id)?.is_some());
            }
            let Some(next) = s.repo.renamed(&gone, &path)? else {
                return Ok(false);
            };
            path = next;
        }
    }

    /// Whether Git's newest commit of the source has this file. Its history keeps it, also if the page goes to another source.
    pub fn is_in_git(&self, source: &str, path: &str) -> Result<bool> {
        let s = &*self.source(source)?;
        let at = self.followed(source)?;
        let there = at.map(|at| s.repo.read_all(&at, &[path.into()]));
        Ok(there.transpose()?.is_some_and(|b| b[0].is_some()))
    }

    /// The page's file as `move_page` would write it. Nothing is moved.
    pub fn would_move(
        &self,
        m: &Move,
        save: Save,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Vec<u8>> {
        let from = &*self.source(&m.from)?;
        self.ask(check)?;
        let _one = from.one.lock().unwrap();
        let at = self.catch_up(from)?;
        let _locks = self.lock([(&*m.from, &*m.path), (&m.to, &m.new_path)].into_iter());
        let (it, _) = self.moved(m, save, Value::Null, at.as_deref())?;
        let file = it.save.files.into_iter().next();
        Ok(file.and_then(|f| f.bytes).map_or_else(Vec::new, |b| b.0))
    }

    /// `save` has no files. Of a page that is private because of where it is, the text says so from now on, unless `opens`. One that is closed because of
    /// what it was made from always says so. `known` with `id:out` tells whether the old file has gone. If somebody has made another file of that name in
    /// Git, both are held, and the page is back: whoever settles both moves it again.
    pub fn move_page(
        &self,
        m: &Move,
        mut save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let (from, to) = (&*self.source(&m.from)?, &*self.source(&m.to)?);
        self.ask(check)?;
        if save.asked.is_empty() {
            let what = (&m.from, &m.path, &m.to, &m.new_path, m.opens, &save.settles);
            save.asked = hash(&serde_json::to_vec(&what)?)[..16].into();
        }
        // Otherwise a save of the old file could be on its way to Git, or be there and not in the store.
        let mut both = vec![from];
        both.extend((m.from != m.to).then_some(to));
        both.sort_by_key(|s| &s.place.source);
        let _both: Vec<_> = both.iter().map(|s| s.one.lock().unwrap()).collect();
        let at = self.catch_up(from)?;
        // What came with a copied page is in no file, so it has nothing to come back from. Git takes that move now, or there is none: what waits there goes first.
        // A round can lock files itself, so it's over before this locks any. Whoever saves one of them in between is seen below.
        let there = self.is_from_a_copy(m)?.then(|| self.round_of(to).and_then(|_| self.followed(&m.to)));
        let locks = self.lock([(&*m.from, &*m.path), (&m.to, &m.new_path)].into_iter());
        if let Some(known) = self.asked_before(&m.to, &save)? {
            return Ok(known);
        }
        let Some(there) = there else {
            let (it, with) = self.moved(m, save, answer, at.as_deref())?;
            return self.write(&it, &with, check);
        };
        let there = there.or_else(|why| refuse(format!("git_waits: {why}")))?;
        let (it, with) = self.moved(m, save, answer, at.as_deref())?;
        if it.private.is_empty() || self.for_private().contains(&m.to) {
            // The save that takes an older page of that name away may still wait for another source, and would take this one.
            let path = std::slice::from_ref(&m.new_path);
            let old = there.as_ref().map(|at| to.repo.read_all(at, path));
            if old.transpose()?.is_some_and(|b| b[0].is_some()) {
                return refuse(format!("git_waits: Git still has another {}", m.new_path));
            }
            let waits = to.repo.would_wait(&it.save, there.as_deref());
            if let Some(why) = waits.unwrap_or_else(|why| Some(why.to_string())) {
                return refuse(format!("git_waits: {why}"));
            }
        }
        let known = self.write(&it, &with, check)?;
        drop(locks);
        self.round_of(to).ok();
        Ok(self.known(&known.id)?.unwrap_or(known))
    }
    fn is_from_a_copy(&self, m: &Move) -> Result<bool> {
        let Some(slug) = self.pages.slug(&m.path) else {
            return Ok(false);
        };
        let v = self.engine.store.snapshot()?;
        let page = v.unchecked().page_from(&m.from, &slug, &m.path)?;
        page.map_or(Ok(false), |(id, p)| v.unchecked().is_from_a_copy(id, &p))
    }

    /// The save that puts the page into its new source, and those that go with it. Whoever calls has both files locked.
    fn moved(
        &self,
        m: &Move,
        mut save: Save,
        answer: Value,
        at: Option<&str>,
    ) -> Result<(Saving, Vec<Saving>)> {
        let (from, to) = (&*self.source(&m.from)?, &*self.source(&m.to)?);
        if m.from == m.to || !save.files.is_empty() {
            return refuse("not_a_move: within a source, save the file with its new path");
        }
        let (Some(slug), Some(new_slug)) = (self.pages.slug(&m.path), self.pages.slug(&m.new_path))
        else {
            return refuse("not_a_page: only pages go to another source");
        };
        self.has_its_own(to)?;
        let v = self.engine.store.snapshot()?;
        let page = v.unchecked().page_from(&m.from, &slug, &m.path)?;
        let may_read = |p: &(u64, _)| Ok::<_, Error>(v.read_page(&m.by, p.0)?.is_some());
        let may_read = page.as_ref().map(may_read).transpose()?.unwrap_or(false);
        let (true, Some(mut bytes)) = (may_read, self.newest(from, &m.path)?.bytes) else {
            return refuse(format!("no_such_page: {} isn't in {}", m.path, m.from));
        };
        if m.seen.as_ref().is_some_and(|seen| *seen != bytes) {
            return refuse("changed_meanwhile");
        }
        // Whoever owns the new source would read all of the text.
        let id = page.as_ref().map_or(0, |p| p.0);
        let whole = v.unchecked().get::<Body>(id, 0)?.unwrap_or_default();
        let his = v.read_body(&m.by, id)?.unwrap_or_default();
        if (&his.truth, &his.timeline) != (&whole.truth, &whole.timeline) {
            return refuse(format!(
                "private_fact: some lines of {} are only for whoever owns it, so only they can move it",
                m.path
            ));
        }
        if self.newest(to, &m.new_path)?.bytes.is_some() {
            return refuse(format!("name_taken: {} is in {}", m.new_path, m.to));
        }
        let held: Vec<Known> = [&m.from, &m.to].iter().flat_map(|s| self.held(s)).collect();
        if let Some(id) = save
            .settles
            .iter()
            .find(|id| held.iter().all(|k| k.id != **id))
        {
            return refuse(format!("not_held: {id}"));
        }
        let names = self.engine.look(|all| names(all, &m.from, &m.path));
        let is_left = |k: &&Known| {
            let files = k.save.iter().flat_map(|s| &s.files);
            k.source == m.from
                && !save.settles.contains(&k.id)
                && files
                    .flat_map(|f| std::iter::once(&f.path).chain(&f.from))
                    .any(|p| names.contains(p))
        };
        if let Some(k) = held.iter().find(is_left) {
            return refuse(format!("is_held: settle {} first", k.id));
        }

        let is_private = |bytes: &[u8]| -> Result<(bool, Text)> {
            let text = self.pages.read(&m.to, &m.new_path, bytes);
            let text = text.or_else(|why| refuse(format!("unreadable: {why}")))?;
            let text = text.map_or_else(|| refuse("not_a_page"), Ok)?;
            Ok((text.content.page.is_private(), text))
        };
        let (mut is_marked, mut text) = is_private(&bytes)?;
        let of_one = self.for_private();
        // The mark may have been taken out of its file by hand. Only its row says so then, and where it goes nobody would know.
        let has_lost_it = !is_marked && page.is_some_and(|p| p.1.is_private());
        let access = self.engine.store.newest().access.clone();
        let whose = access.read_by_one(&m.from);
        let leaves =
            whose.is_some() && whose != access.read_by_one(&m.to) && !of_one.contains(&m.to);
        if m.opens && is_marked {
            return refuse(format!("still_marked: {} says it's private", m.path));
        }
        if m.opens && has_lost_it {
            return refuse("changed_meanwhile");
        }
        // What it was made from stays behind, and closes nothing there.
        let closes = access.is_closed(&m.to, &new_slug) || v.unchecked().is_closed_with_another(id)?;
        if !is_marked && (closes || !m.opens && (has_lost_it || leaves)) {
            let marked = self.pages.marked_private(&bytes);
            bytes = marked.or_else(|why| refuse(format!("mark_missing: {}: {why}", m.path)))?;
            (is_marked, text) = is_private(&bytes)?;
            if !is_marked {
                return refuse(format!("mark_missing: {}", m.path));
            }
        }

        // The new source would have it from the file alone, and that calls it open.
        if !is_marked
            && !of_one.contains(&m.to)
            && v.unchecked().keeps_private(id, &text.content)?
        {
            return refuse(format!(
                "private_fact: {} has a private fact that its file calls open. Take the fact out, or make the page private first",
                m.path
            ));
        }

        let new = |path: &str, bytes: Option<Vec<u8>>, base: Base| File {
            path: path.into(),
            bytes: bytes.map(Bytes),
            base,
            from: None,
        };
        save.files
            .push(new(&m.new_path, Some(bytes), Base::Nothing));
        let all = v
            .unchecked()
            .withdrawals_with(&m.from, &slug, &text.content)?;
        self.go_along(all, &slug, (&m.to, &new_slug), &mut save.files)?;
        save.check().or_else(refuse)?;

        let there = match at {
            Some(at) => from.repo.read_all(at, &names)?,
            None => Vec::new(),
        };
        let gone: Vec<File> = names
            .iter()
            .zip(there)
            .filter_map(|(path, b)| Some(new(path, None, Base::Bytes(Bytes(b?)))))
            .collect();
        let left = Saving {
            opens: names,
            after: save.id.clone(),
            ..Saving::new(
                &m.from,
                Save {
                    id: format!("{}:out", save.id),
                    files: gone,
                    why: why(&m.path),
                    settles: Vec::new(),
                    ..save.clone()
                },
            )
        };
        let mut it = Saving {
            moved_from: Some((m.from.clone(), m.path.clone())),
            answer,
            ..Saving::new(&m.to, save)
        };
        let apart = self.mark(to, &mut it, &std::collections::BTreeMap::new())?;
        let with: Vec<Saving> = std::iter::once(left).chain(apart).collect();
        Ok((it, with))
    }
}
