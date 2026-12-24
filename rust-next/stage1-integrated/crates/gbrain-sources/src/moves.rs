//! A page goes from one source to another, which has a repository of its own. It's one save for everybody who reads, and two in Git: the page is in its
//! new source first, and then it goes from the old one. That one's history keeps its text.

use crate::{Inner, Known, names, refuse};
use gbrain_git::{Base, Bytes, File, Save, hash};
use gbrain_records::access::Access;
use gbrain_records::files::Text;
use gbrain_records::rows::Saving;
use gbrain_records::store::Result;
use serde_json::Value;

/// Which page, and where it goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Move {
    pub from: String,
    pub path: String,
    pub to: String,
    pub new_path: String,
    /// It's private, and everybody who is in may read it from now on. Whoever owns it says so. Its text can't be marked private then.
    pub opens: bool,
}

impl Inner {
    /// Whether Git's newest commit of the source has this file. Its history keeps it, also if the page goes to another source.
    pub fn is_in_git(&self, source: &str, path: &str) -> Result<bool> {
        let s = self.source(source)?;
        let at = self.followed(source)?;
        let there = at.map(|at| s.repo.read_all(&at, &[path.into()]));
        Ok(there.transpose()?.is_some_and(|b| b[0].is_some()))
    }

    /// `save` has no files. Of a page that is private because of where it is, the text says so from now on, unless `opens`. `known` with `id:out` tells
    /// whether the old file has gone. If somebody has made another file of that name in Git, both are held, and the page is back: whoever settles both
    /// moves it again.
    pub fn move_page(
        &self,
        m: &Move,
        mut save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let (from, to) = (self.source(&m.from)?, self.source(&m.to)?);
        if m.from == m.to || !save.files.is_empty() {
            return refuse("not_a_move: within a source, save the file with its new path");
        }
        let (Some(slug), Some(new_slug)) = (self.pages.slug(&m.path), self.pages.slug(&m.new_path))
        else {
            return refuse("not_a_page: only pages go to another source");
        };
        let what = (&m.from, &m.path, &m.to, &m.new_path, m.opens, &save.settles);
        save.asked = hash(&serde_json::to_vec(&what)?)[..16].into();
        // Otherwise a save of the old file could be on its way to Git, or be there and not in the store.
        let _one = from.one.lock().unwrap();
        let at = self.catch_up(from)?;
        let _locks = self.lock([(&*m.from, &*m.path), (&m.to, &m.new_path)].into_iter());
        if let Some(known) = self.asked_before(&m.to, &save)? {
            return Ok(known);
        }
        let out = format!("{}:out", save.id);
        if self.known(&out)?.is_some() {
            return refuse("idempotency_conflict");
        }
        let Some(mut bytes) = self.newest(from, &m.path)?.bytes else {
            return refuse(format!("no_such_page: {} isn't in {}", m.path, m.from));
        };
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

        let v = self.engine.store.snapshot()?;
        let is_private = |bytes: &[u8]| -> Result<(bool, Text)> {
            let text = self.pages.read(&m.to, &m.new_path, bytes);
            let text = text.or_else(|why| refuse(format!("unreadable: {why}")))?;
            let text = text.map_or_else(|| refuse("not_a_page"), Ok)?;
            Ok((text.content.page.is_private(), text))
        };
        let (mut is_marked, mut text) = is_private(&bytes)?;
        let of_one = self.for_private();
        let page = v.unchecked().page_from(&m.from, &slug, &m.path)?;
        let was_private = of_one.contains(&m.from) || page.is_some_and(|p| p.1.is_private());
        if m.opens && is_marked {
            return refuse(format!("still_marked: {} says it's private", m.path));
        }
        if was_private && !is_marked && !m.opens && !of_one.contains(&m.to) {
            let marked = self.pages.marked_private(&bytes);
            bytes = marked.or_else(|why| refuse(format!("mark_missing: {}: {why}", m.path)))?;
            (is_marked, text) = is_private(&bytes)?;
            if !is_marked {
                return refuse(format!("mark_missing: {}", m.path));
            }
        }

        let new = |path: &str, bytes: Option<Vec<u8>>, base: Base| File {
            path: path.into(),
            bytes: bytes.map(Bytes),
            base,
            from: None,
        };
        save.files
            .push(new(&m.new_path, Some(bytes), Base::Nothing));
        for mut w in v
            .unchecked()
            .withdrawals_with(&m.from, &slug, &text.content)?
        {
            w.source.clone_from(&m.to);
            if w.subject == slug {
                w.subject.clone_from(&new_slug);
            }
            if !v.unchecked().is_withdrawn_in_file(&w)? {
                save.files
                    .push(new(&w.path(), Some(w.text().into()), Base::Nothing));
            }
        }
        save.check().or_else(refuse)?;

        let there = match at {
            Some(at) => from.repo.read_all(&at, &names)?,
            None => Vec::new(),
        };
        let gone = names
            .iter()
            .zip(there)
            .filter_map(|(path, b)| Some(new(path, None, Base::Bytes(Bytes(b?)))));
        let left = Saving {
            source: m.from.clone(),
            save: Save {
                id: out,
                files: gone.collect(),
                why: format!("{} is in another source now", m.path),
                settles: Vec::new(),
                asked: String::new(),
                ..save.clone()
            },
            opens: names,
            private: Vec::new(),
            purges: Vec::new(),
            purged: Vec::new(),
            undone: false,
            moved_from: None,
            after: save.id.clone(),
            answer: Value::Null,
        };
        let mut it = Saving {
            source: m.to.clone(),
            save,
            opens: Vec::new(),
            private: Vec::new(),
            purges: Vec::new(),
            purged: Vec::new(),
            undone: false,
            moved_from: Some((m.from.clone(), m.path.clone())),
            after: String::new(),
            answer,
        };
        self.mark(to, &mut it)?;
        self.write(&it, Some(&left), check)
    }
}
