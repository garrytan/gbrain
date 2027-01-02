//! Reading, writing, deleting and restoring whole pages.

use crate::commands::{Ask, Plan, Shown, expect, hash, name_taken, normal, notice, tags_of_row};
use crate::facts::{as_shown, as_the_store, saved_by_others, timeline};
use crate::kept::{with_labels_of, with_tables_of, with_timeline_of};
use crate::page::{
    Mark, body, edited, is_open, mark, names_its_readers, revision, with_mark, with_section,
    with_trust_of,
};
use crate::{Result, refuse};
use gbrain_git::{Base, Bytes, File};
use gbrain_pages::Files;
use gbrain_records::files::Pages;
use gbrain_records::rows::{Fact, Page, Take, TimelineEntry};
use gbrain_records::store::Called;
use gbrain_sources::{Move, State};
use serde_json::{Value, json};
use std::cell::RefCell;

/// The size of a page from which on somebody may have got only a part of it.
const LONG: usize = 256 * 1024;
const NOT_THERE: &str = "There is no such page, or you can't read it.";

fn not_there<T>(slug: &str) -> Result<T> {
    refuse(
        "page_not_found",
        format!("{NOT_THERE} {slug}"),
        "Look for it with query. A deleted one is read with include_deleted: true, and restore_page brings it back.",
    )
}

/// The text below the fields, without the empty lines above it.
fn text_below(file: &str) -> &str {
    file[body(file)..].trim_start_matches(['\n', '\r'])
}
/// It without the timeline, and the timeline.
fn parts(file: &str) -> (&str, &str) {
    let (text, below) = (text_below(file), &file[timeline(file)..]);
    let above = &text[..text.len().saturating_sub(below.len())];
    (above, below.find('\n').map_or("", |n| &below[n + 1..]))
}

fn file_of(shown: &Shown, new: Option<String>) -> File {
    File {
        path: shown.path.clone(),
        bytes: new.map(|t| Bytes(t.into_bytes())),
        base: shown.newest.base.clone(),
        from: None,
    }
}

fn days_stay() -> Value {
    notice("timeline_kept", "The new text leaves out parts of the page's timeline, so the page keeps them. To take them away, save the page with a heading \"## Timeline\" and only the entries that should stay.")
}
fn add_notices(answer: &mut Value, more: Vec<Value>) {
    if !more.is_empty() {
        let mut all = answer["notices"].as_array().cloned().unwrap_or_default();
        all.extend(more);
        answer["notices"] = all.into();
    }
}

impl Ask<'_> {
    pub fn get_page(&self) -> Result<Value> {
        let given = self.need("slug", self.p.slug.as_ref())?;
        let (name, anchor) = given
            .split_once("#line=")
            .map_or((given, None), |(n, a)| (n, Some(a)));
        let ask = |p: &str| -> Option<usize> { p.parse().ok().filter(|n| *n > 0) };
        let window = match anchor {
            Some(a) => {
                let (from, to) = a.split_once('-').unwrap_or((a, a));
                match (ask(from), ask(to)) {
                    (Some(from), Some(to)) if from <= to => Some((from, to - from + 1)),
                    _ => {
                        return refuse(
                            "invalid_params",
                            format!("{given} doesn't name lines."),
                            "Use people/alice-example#line=42 or #line=42-80.",
                        );
                    }
                }
            }
            None => self.p.lines.map(|l| (l.from, l.count)),
        };
        if window.is_some_and(|(from, count)| from == 0 || count == 0) {
            return refuse(
                "invalid_params",
                "lines counts from 1.",
                "Pass lines: { \"from\": 1, \"count\": 200 }.",
            );
        }
        let Some((page, stored)) = self.find(name)? else {
            let name = self.name(name)?;
            return if self.p.include_deleted {
                self.get_deleted(&name)
            } else {
                not_there(&name)
            };
        };
        let (above, below) = stored
            .as_ref()
            .map_or_else(|| parts(&page.seen), |b| (&*b.truth, &*b.timeline));
        let fields = &page.page.frontmatter;
        let is_closed = self.host.store().snapshot()?.unchecked().is_closed_with_another(page.number)?;
        let mut out = json!({
            "slug": page.page.slug, "source_id": page.source, "type": page.page.kind, "title": page.page.title, "revision": revision(&page.seen),
            "visibility": self.visibility(&page.source, page.is_private() || is_closed), "frontmatter": fields,
            "tags": fields.get("tags").cloned().unwrap_or_else(|| json!([])), "persistence": self.in_git(&page.source, &page.newest.state),
        });
        let mut notices = Vec::new();
        if stored.is_some() {
            out["tags"] = self.tags(&page)?.into();
            out["persistence"] = json!({ "mode": "database", "file_written": false });
            notices.push(notice("no_file", "This page came into this copy without a file, so it can be read here, but not changed."));
        }
        if stored.is_none() && self.host.is_gone(&page.source) {
            out["persistence"] = json!({ "mode": "database", "file_written": false });
            notices.push(notice("no_repository", "The repository of this source can't be read now. This is the page as the brain read it last, and it can't be changed until the repository is back."));
        }
        // Whoever reads isn't kept from it by a disk that can't be read any further.
        let beside = match self.beside(&page) {
            Ok(0) => None,
            Ok(n) => Some(format!("{n} facts, takes or timeline entries came with this page into the copy and aren't in its text, because not everybody may read them or it never had them. They are kept beside it.")),
            Err(_) => Some("There may be facts, takes or timeline entries that are kept beside this page and aren't in its text. That can't be looked up now.".into()),
        };
        if let Some(said) = beside {
            notices.push(notice("kept_beside", &said));
        }
        if !notices.is_empty() {
            out["notices"] = notices.into();
        }
        if normal(name).ok().as_ref() != Some(&page.page.slug) && name.trim() != page.page.slug {
            out["resolved_slug"] = page.page.slug.clone().into();
        }
        // Lines are counted on into the timeline.
        let text = text_below(&page.seen);
        let window = match (window, self.p.around_chunk_id) {
            (None, Some(chunk)) => Some(self.around(&page, chunk)?),
            (w, _) => w,
        };
        if let Some((from, count)) = window {
            let all: Vec<&str> = text.split_inclusive('\n').collect();
            let to = all.len().min(from.saturating_add(count) - 1);
            let window = if from > all.len() {
                String::new()
            } else {
                all[from - 1..to].concat()
            };
            out["body"] = "window".into();
            out["window"] = json!({ "text": window, "line_start": from, "line_end": to });
            out["size"] = json!({ "total_lines": all.len(), "total_bytes": text.len() });
            out["truncated"] = (from > 1 || to < all.len()).into();
            return Ok(out);
        }
        out["compiled_truth"] = above.into();
        out["timeline"] = below.into();
        if self.p.include_content {
            out["content"] = page.seen.into();
        }
        Ok(out)
    }

    fn tags(&self, page: &Shown) -> Result<Vec<String>> {
        let now = self.host.store().snapshot()?;
        let row = now.unchecked().get::<Page>(page.number, 0)?;
        Ok(tags_of_row(&page.page, &row.unwrap_or_default().kept))
    }
    /// How many rows of a copied page its file doesn't say. Only its owner is told.
    fn beside(&self, page: &Shown) -> Result<usize> {
        if !self.owns(&self.access(), &page.source) {
            return Ok(0);
        }
        let now = self.host.store().snapshot()?;
        let all = now.unchecked();
        let id = page.number;
        let kept = all.get::<Page>(id, 0)?.unwrap_or_default().kept;
        // It didn't come from another brain.
        if kept.is_null() {
            return Ok(0);
        }
        let rows = |table: &str| kept["rows"][table].as_array().map_or(0, Vec::len);
        let mut n = rows("takes") + rows("timeline_entries");
        n += (all.children::<Take>(id)?.iter())
            .filter(|t| t.1.stays)
            .count();
        n += (all.children::<TimelineEntry>(id)?.iter())
            .filter(|e| e.1.stays)
            .count();
        for f in all.facts_of(id)? {
            let f = all.get::<Fact>(f, 0)?;
            n += usize::from(f.is_some_and(|f| !f.in_file && f.expired_at.is_empty()));
        }
        Ok(n)
    }

    /// The lines that a passage of a search result is from, with some around it.
    fn around(&self, page: &Shown, chunk: u64) -> Result<(usize, usize)> {
        const AROUND: usize = 10;
        // A passage has the rows' own numbers.
        let whole = if page.path.is_empty() || self.owns(&self.access(), &page.source) {
            page.file.clone()
        } else {
            as_shown(&page.file, false)
        };
        let whole = text_below(&whole);
        let all = self
            .host
            .store()
            .snapshot()?
            .read_chunks(&self.who.caller, page.number)?;
        let text = usize::try_from(chunk)
            .ok()
            .and_then(|n| all.get(n))
            .map(|c| c.text.trim());
        let Some((at, to)) = text
            .filter(|t| !t.is_empty())
            .and_then(|t| place_of(whole, t))
        else {
            return refuse(
                "revision_changed",
                "The page has no such passage any more.",
                "Search again and use chunk of the new citation, or read the page by lines.",
            );
        };
        let first = whole[..at].matches('\n').count() + 1;
        let from = first.saturating_sub(AROUND).max(1);
        let last = first + whole[at..to].matches('\n').count();
        Ok((from, last + AROUND - from + 1))
    }

    /// The path of a deleted page, what it last said, and whether it was private. Hidden from whom it was hidden before.
    fn deleted(&self, slug: &str, source: &str) -> Result<Option<(String, String, bool)>> {
        let path = self.host.path(source, slug)?;
        let access = self.access();
        if !self.reads(source) || self.host.file(source, &path)?.bytes.is_some() {
            return Ok(None);
        }
        let last = self
            .host
            .last(source, &path)?
            .and_then(|b| String::from_utf8(b).ok())
            .map(|t| as_the_store(&t).into_owned());
        // Somebody may have taken the mark out of its file by hand.
        let now = self.host.store().snapshot()?;
        let page = now
            .unchecked()
            .called(source, slug)?
            .into_iter()
            .filter(|c| c.1 == Called::Deleted)
            .max()
            .map(|c| c.0);
        let mut was_private = page
            .map_or(Ok(None), |p| now.unchecked().get::<Page>(p, 0))?
            .is_some_and(|p| p.is_private())
            || access.is_closed(source, slug);
        // What it was made from can be closed, and then so is this, without a mark.
        let mut is_closed = page.map_or(Ok(false), |p| now.unchecked().is_closed_with_another(p))?;
        // A brain that was made again has no deleted page, and knows it from what it said.
        if let Some(text) = &last {
            was_private |= match Files.read(source, &path, text.as_bytes()) {
                Ok(Some(t)) => {
                    let (said, body) = (&t.content.page, &t.content.body);
                    is_closed |= now.unchecked().is_closed(page.unwrap_or_default(), said)?;
                    now.unchecked().was_private_text(source, slug, said, body)?
                }
                _ => now.unchecked().has_private_texts(source, slug)?,
            };
        }
        let may = |text: &String| self.owns(&access, source) || !was_private && !is_closed && is_open(text);
        Ok(last.filter(may).map(|text| (path, text, was_private)))
    }
    fn get_deleted(&self, slug: &str) -> Result<Value> {
        let sources = self
            .p
            .source_id
            .clone()
            .map_or_else(|| self.host.sources(), |s| vec![s]);
        for source in sources {
            if let Some((path, text, _)) = self.deleted(slug, &source)?
                && !self.host.went_elsewhere(&source, &path)?
            {
                let seen = self.seen(&source, &text);
                let (above, below) = parts(&seen);
                return Ok(
                    json!({ "slug": slug, "source_id": source, "deleted": true, "revision": revision(&seen), "compiled_truth": above, "timeline": below, "content": seen }),
                );
            }
        }
        not_there(slug)
    }

    /// There is no page to change.
    pub(crate) fn gone<T>(&self, source: &str, slug: &str) -> Result<T> {
        if let Some(p) = self.page_called(source, slug)? {
            return refuse(
                "page_not_found",
                format!("{slug} is called {} now. Nothing was changed.", p.page.slug),
                format!("Pass slug: {}.", p.page.slug),
            );
        }
        self.not_elsewhere(source, slug)?;
        not_there(slug)
    }
    /// The page to write over, if it's the one he read. A name that is taken by something he can't read is no name for a new page.
    fn to_change(&self, source: &str, slug: &str) -> Result<Option<Shown>> {
        let found = self.page(source, slug)?;
        if found.is_none()
            && self.p.expected_revision.is_some()
            && self.page_called(source, slug)?.is_some()
        {
            return self.gone(source, slug);
        }
        if found.is_none() {
            self.not_elsewhere(source, slug)?;
        }
        expect(&self.p, found.as_ref().map(|o| o.seen.as_str()))?;
        if found.is_none()
            && self
                .host
                .file(source, &self.host.path(source, slug)?)?
                .bytes
                .is_some()
        {
            return name_taken();
        }
        Ok(found)
    }

    /// Whether only the page's owner reads it, and everybody would with this text. What it was made from closes a page without a mark, as long as it says so.
    fn opens(&self, source: &str, old: &Shown, new: &str) -> Result<bool> {
        let mark = mark(new);
        if mark == Mark::Private || self.is_whole_private(source) {
            return Ok(false);
        }
        if old.is_private() {
            return Ok(mark == Mark::World);
        }
        let now = self.host.store().snapshot()?;
        let now = now.unchecked();
        if !now.is_closed_with_another(old.number)? {
            return Ok(false);
        }
        let file = format!("{}.md", old.page.slug);
        Ok(match Files.read(source, &file, new.as_bytes()) {
            Ok(Some(t)) => !now.is_closed(old.number, &t.content.page)?,
            _ => true,
        })
    }

    /// The finished save of a page's new text.
    /// The files for this new text of a page. It says who wrote it, unless he only added an entry: that has its own line with whom it's from.
    pub(crate) fn changed(&self, source: String, slug: &str, old: Option<&Shown>, new: &str, is_entry: bool) -> Result<Plan> {
        let was = old.map(|o| o.file.as_str());
        let all_private = self.is_all_private(&source);
        let slug = old.map_or(slug, |o| &o.page.slug);
        let is_closed = self.access().is_closed(&source, slug);
        if mark(new) == Mark::World {
            if all_private {
                return self.stays_closed(&source);
            }
            if is_closed {
                return self.is_ruled(slug);
            }
        }
        let was_private = old.is_some_and(Shown::is_private);
        let (new, mut notices) = old.map_or_else(
            || Ok((new.into(), Vec::new())),
            |o| with_tables_of(&o.seen, new, self.owns(&self.access(), &source)),
        )?;
        let new = &*new;
        // Whoever left a table out may not know that its rows would be open too, and nobody takes a commit back.
        if !notices.is_empty() && old.map_or(Ok(false), |o| self.opens(&source, o, new))? {
            return refuse(
                "visibility_not_applied",
                "The page is private, and it has a facts, takes or links table that the new text leaves out. Everybody could read those rows, and they would be in Git. Nothing was saved.",
                "Send each table with the rows that everybody may read, or without rows. get_page gives them with include_content: true.",
            );
        }
        let kept = with_mark(was_private || all_private || is_closed, new)?;
        let is_kept = mark(&kept) != mark(new);
        let file = match was {
            Some(was) if !self.owns(&self.access(), &source) => saved_by_others(was, &kept, is_entry)?,
            Some(was) if was == kept || is_entry => kept,
            _ => with_trust_of(was, &kept)?,
        };
        let is_private = mark(&file) == Mark::Private;
        if is_private {
            self.check_private(&self.access(), &source)?;
        }
        let mut answer = json!({
            "slug": slug, "status": "created_or_updated", "revision": revision(&self.seen(&source, &file)), "noop": false,
            "visibility": self.visibility(&source, is_private),
        });
        if is_closed && !was_private {
            notices.push(notice(
                "visibility_kept",
                "The page is private, because a folder rule covers its name. The brain has that rule from the time before it moved to this engine."
            ));
        } else if is_private && names_its_readers(new) {
            notices.push(notice(
                "visibility_kept",
                "The page is private, because it has a list of readers in readable_by, and on this engine only its owner reads such a page. To open it, take that line out and say `visibility: world`."
            ));
        } else if is_kept {
            notices.push(notice(
                "visibility_kept",
                "The page is private and stays private. A text without the mark doesn't lift it: only `visibility: world` between the --- lines does."
            ));
        } else if is_private && !was_private && old.is_some() && !self.is_whole_private(&source) {
            notices.push(notice(
                "still_in_git",
                "From now on the page is private and in no commit. What it said until now stays in Git, where whoever has the repository can read it."
            ));
        }
        if !notices.is_empty() {
            answer["notices"] = notices.into();
        }
        let path = old.map_or_else(|| self.host.path(&source, slug), |o| Ok(o.path.clone()))?;
        // Saved like this, nobody could read it back.
        if Files.slug(&path).as_deref() != Some(slug)
            || matches!(Files.read(&source, &path, file.as_bytes()), Ok(None))
        {
            return refuse(
                "invalid_params",
                format!(
                    "A file {path} isn't read as a page: it has the name of a note about its folder, or is where programs keep theirs. Nothing was saved."
                ),
                "Choose another name. In a folder, a note is a page if it has a title between its --- lines.",
            );
        }
        let files = match old {
            Some(old) if old.file == file => {
                answer["noop"] = true.into();
                Vec::new()
            }
            Some(old) => vec![file_of(old, Some(file))],
            None => vec![File {
                path,
                bytes: Some(Bytes(file.into_bytes())),
                base: Base::Nothing,
                from: None,
            }],
        };
        Ok(Plan {
            source,
            files,
            is_private,
            loose: None,
            answer,
        })
    }

    /// Whether this text can be all of the page that he read, and not the part of it that he got. The rules of the other engines, in large-page-guard.ts.
    /// Every size is of what he may read, so that none tells him of the rest.
    fn is_whole(&self, old: &str, new: &str) -> Result<()> {
        let (had, has) = (text_below(old).len(), text_below(new).len());
        let is_capture = self.name == "capture";
        // On the brain's own machine a page is always read whole.
        if had > LONG && !self.who.caller.local {
            if self.p.expected_revision.is_none() {
                return refuse(
                    "revision_required",
                    format!("The page has {had} bytes. One with more than {LONG} is only replaced by whoever names the revision that he read, also with force. Nothing was saved."),
                    "Change a part of it with edit_page, or send all of it with expected_revision. get_page gives the revision.",
                );
            }
            if has < had.div_ceil(2) && !self.p.allow_shrink {
                return refuse(
                    "page_shrink_refused",
                    format!("The page has {had} bytes and this text {has}, which is less than half. Who sends a part of a long page as the whole one deletes the rest. Nothing was saved."),
                    if is_capture {
                        "Change a part of it with edit_page. If this is all that the page should say, use put_page with expected_revision and allow_shrink: true."
                    } else {
                        "Change a part of it with edit_page. If this is all that the page should say, pass allow_shrink: true."
                    },
                );
            }
        }
        let says = |file: &str| {
            let (above, below) = parts(file);
            !above.trim().is_empty() || !below.trim().is_empty()
        };
        if self.p.allow_empty || says(new) || !says(old) {
            return Ok(());
        }
        refuse(
            "invalid_params",
            "The page has a text, and this one is empty. Nothing was saved.",
            if is_capture {
                "Send the text. To empty the page, use put_page with allow_empty: true."
            } else {
                "Send the text. To empty the page all the same, pass allow_empty: true."
            },
        )
    }

    pub fn put_page(&self) -> Result<Value> {
        let slug = self.slug()?;
        let Some(new) = &self.p.content else {
            return refuse(
                "invalid_params",
                "put_page needs content.",
                "Pass the whole page as Markdown in content.",
            );
        };
        if self.p.force && self.p.expected_revision.is_some() {
            return refuse(
                "invalid_params",
                "expected_revision and force contradict each other. Nothing was saved.",
                "Pass expected_revision alone to change what you read, or force alone to write over whatever is there.",
            );
        }
        self.save(|| {
            let source = self.target()?;
            let old = self.to_change(&source, &slug)?;
            let mut with_days = None;
            let (new, mut more, has_tags) = old.as_ref().map_or_else(|| (new.clone(), Vec::new(), false), |o| with_labels_of(&o.seen, new));
            let new = &new;
            if let Some(old) = &old {
                self.is_whole(&old.seen, new)?;
                // As for a table that was left out.
                if has_tags && self.opens(&source, old, new)? {
                    return refuse(
                        "visibility_not_applied",
                        "The page is private, and it has tags that the new text leaves out. Everybody could read them, and they would be in Git. Nothing was saved.",
                        "Send `tags` between the --- lines with those that everybody may read, or `tags: []`. get_page gives the page's tags.",
                    );
                }
                if !self.p.allow_empty || !text_below(new).trim().is_empty() {
                    with_days = with_timeline_of(&old.seen, new)?;
                }
                // As for a table that was left out.
                if with_days.is_some() && self.opens(&source, old, new)? {
                    return refuse(
                        "visibility_not_applied",
                        "The page is private, and it has dated entries in its timeline that the new text leaves out. Everybody could read them, and they would be in Git. Nothing was saved.",
                        "Send the timeline with the entries that everybody may read, or only its heading \"## Timeline\". get_page gives them with include_content: true.",
                    );
                }
            }
            let before = if old.is_none() { self.page_called(&source, &slug)? } else { None };
            let mut plan = self.changed(source, &slug, old.as_ref(), with_days.as_ref().unwrap_or(new), false)?;
            if with_days.is_some() {
                more.push(days_stay());
            }
            if let Some(p) = before {
                more.push(notice("name_used_before", &format!("This is a new page. {} was called {slug} before, and is only found by its own name from now on.", p.page.slug)));
            }
            add_notices(&mut plan.answer, more);
            Ok(plan)
        })
    }

    pub fn edit_page(&self) -> Result<Value> {
        let slug = self.slug()?;
        self.save(|| {
            let source = self.target()?;
            let Some(old) = self.page(&source, &slug)? else {
                return self.gone(&source, &slug);
            };
            expect(&self.p, Some(&old.seen))?;
            let mut with_days = None;
            let new = match (&self.p.edits, &self.p.section) {
                (Some(edits), None) => edited(&old.seen, edits)?,
                (None, Some(section)) => {
                    let new = with_section(&old.seen, section)?;
                    with_days = with_timeline_of(&old.seen, &new)?;
                    new
                }
                _ => return refuse("invalid_params", "edit_page needs either edits or section.", "Pass edits: [{ \"old_text\": \"…\", \"new_text\": \"…\" }], or section: { \"heading\": \"…\", \"mode\": \"append\", \"content\": \"…\" }."),
            };
            let mut plan = self.changed(source, &slug, Some(&old), with_days.as_ref().unwrap_or(&new), false)?;
            if with_days.is_some() {
                add_notices(&mut plan.answer, vec![days_stay()]);
            }
            Ok(plan)
        })
    }

    pub fn delete_page(&self) -> Result<Value> {
        let slug = self.slug()?;
        if self.p.purge {
            return self.purge_page(&slug);
        }
        self.save(|| {
            let source = self.target()?;
            let Some(old) = self.page(&source, &slug)? else {
                return self.gone(&source, &slug);
            };
            expect(&self.p, Some(&old.seen))?;
            let kept = match old.newest.state {
                State::Private => "Its last text stays on this machine, and in no commit. restore_page brings it back.",
                _ if old.is_private() && !self.is_whole_private(&source) => "It stays on this machine, and restore_page brings it back. Somebody committed this private page by hand, so its file stays in Git until it's taken out there.",
                _ => "It stays in Git's history, and restore_page brings it back.",
            };
            let answer = json!({ "slug": old.page.slug, "status": "soft_deleted", "noop": false, "recoverable_until": kept });
            Ok(Plan { source, files: vec![file_of(&old, None)], is_private: false, loose: None, answer })
        })
    }

    pub fn restore_page(&self) -> Result<Value> {
        let slug = self.slug()?;
        let make = || {
            let source = self.target()?;
            if self.page_called(&source, &slug)?.is_some() {
                return refuse(
                    "invalid_params",
                    format!("{slug} isn't deleted. Nothing was changed."),
                    "Read it with get_page.",
                );
            }
            let Some((path, text, was_private)) = self.deleted(&slug, &source)? else {
                return not_there(&slug);
            };
            if self.host.went_elsewhere(&source, &path)? {
                return not_there(&slug);
            }
            let is_closed = self.access().is_closed(&source, &slug);
            let text = match with_mark(was_private || is_closed, &text)? {
                text if is_closed && is_open(&text) => return self.is_ruled(&slug),
                text => text,
            };
            let is_private = !is_open(&text);
            let answer = json!({ "slug": slug, "status": "restored", "revision": revision(&self.seen(&source, &text)), "noop": false, "visibility": self.visibility(&source, is_private) });
            Ok(Plan {
                source,
                files: vec![File {
                    path,
                    bytes: Some(Bytes(text.into_bytes())),
                    base: Base::Nothing,
                    from: None,
                }],
                is_private,
                loose: None,
                answer,
            })
        };
        self.save_with(make, |plan, save, check| {
            (self.host).restore(&plan.source, save, plan.answer.clone(), check)
        })
    }

    /// For good, and only on the brain's own machine.
    fn purge_page(&self, slug: &str) -> Result<Value> {
        if !self.who.caller.local {
            return refuse(
                "permission_denied",
                "A page is purged only on the brain's own machine. Nothing was deleted.",
                format!(
                    "Ask the brain's owner to run gbrain delete {slug} --purge, or delete it without purge."
                ),
            );
        }
        let make = || {
            let source = self.target()?;
            let live = self.page(&source, slug)?;
            if live.is_none() && self.page_called(&source, slug)?.is_some() {
                return self.gone(&source, slug);
            }
            let (path, text, base) = match live {
                Some(p) => (p.path, p.file, p.newest.base),
                None => match self.deleted(slug, &source)? {
                    Some((path, text, _)) => (path, text, Base::Nothing),
                    None => return not_there(slug),
                },
            };
            expect(&self.p, Some(&text))?;
            let mut answer = json!({
                "slug": slug, "status": "purged",
                "residuals": "Taken out of the brain, its search, every waiting save and the current files, and not brought back when the brain is rebuilt from Git. Git's history, other clones, the remote, and older backups may still have the text. If it's a secret, change it.",
            });
            let others = self.host.brain.others_files(&source, &path)?;
            if !others.is_empty() {
                answer["files_of_others"] = json!(others);
                answer["notice"] = "Git has another text under this name, which wasn't made from this page. It stays there, and is a page for everybody who reads this source. If it's yours and should go too, delete it.".into();
            }
            Ok(Plan {
                source,
                files: vec![File {
                    path,
                    bytes: None,
                    base,
                    from: None,
                }],
                is_private: false,
                loose: None,
                answer,
            })
        };
        self.save_with(make, |plan, save, check| {
            (self.host).purge(&plan.source, save, plan.answer.clone(), check)
        })
    }

    /// To another source, under the same name. Only on the brain's own machine: whoever reads that source reads the page from then on.
    pub fn move_page(&self) -> Result<Value> {
        let slug = self.slug()?;
        if !self.who.caller.local {
            return refuse(
                "permission_denied",
                "A page is moved to another source only on the brain's own machine. Nothing was moved.",
                format!("Ask the brain's owner to run gbrain pages move {slug}."),
            );
        }
        let from = self.need("source_id", self.p.source_id.as_ref())?;
        let to = self.need("to", self.p.to.as_ref())?;
        if from == to {
            return refuse(
                "invalid_params",
                "Both sources are the same. Nothing was moved.",
                "Name another source to move the page to.",
            );
        }
        // What the plan was made for.
        let which = RefCell::new(None);
        let make = || {
            let access = self.access();
            self.may_write(&access, from)?;
            self.may_write(&access, to)?;
            if let Some(s) = [from, to].into_iter().find(|s| access.is_all_private(s)) {
                return refuse(
                    "invalid_params",
                    format!(
                        "Everything in source {s} is for the brain's owner alone (owner_only), so its pages don't move."
                    ),
                    "Save what others may read as a page of the other source. Nothing was moved.",
                );
            }
            let Some(old) = self.page(from, &slug)? else {
                if self.page(to, &slug)?.is_some() {
                    return refuse(
                        "already_moved",
                        format!("{slug} isn't in {from} but in {to}. Nothing was moved."),
                        format!("Read it with source_id: {to}."),
                    );
                }
                return self.gone(from, &slug);
            };
            if self.p.expected_revision.is_some() {
                expect(&self.p, Some(&old.seen))?;
            }
            if self.page(to, &slug)?.is_some() {
                return refuse(
                    "page_identity_changed",
                    format!("{to} already has a page named {slug}. Nothing was moved."),
                    "Bring the two texts together in one page and delete the other, then try again.",
                );
            }
            let was_private = old.is_private();
            let m = Move {
                by: self.who.caller.clone(),
                from: from.into(),
                path: old.path.clone(),
                to: to.into(),
                new_path: old.path.clone(),
                // One that says itself that it's private stays so. Only its own text opens it.
                opens: self.p.open && !was_private,
                seen: old.newest.bytes.clone(),
            };
            let mut plan = Plan {
                source: to.into(),
                files: Vec::new(),
                is_private: false,
                loose: None,
                answer: Value::Null,
            };
            let new = self
                .host
                .would_move(&m, self.finished("preview", &hash(&["preview"]), &plan)?)?;
            let is_marked = Some(&new) != m.seen.as_ref();
            let text = as_the_store(&String::from_utf8_lossy(&new)).into_owned();
            plan.is_private = !is_open(&text);
            let facts = self.host.store().snapshot()?;
            let facts = facts.unchecked().facts_of(old.number)?.len();
            plan.answer = json!({
                "slug": old.page.slug, "status": "moved", "from": from, "to": to, "path": old.path, "revision": revision(&text), "facts": facts,
                "was": { "revision": revision(&old.seen), "visibility": self.visibility(from, was_private), "marked": was_private },
                "visibility": self.visibility(to, plan.is_private), "marks_private": is_marked, "noop": false,
            });
            which.replace(Some(m));
            Ok(plan)
        };
        if self.p.preview {
            let mut plan = make()?;
            self.say_who_reads(&mut plan);
            plan.answer["status"] = "preview".into();
            return Ok(plan.answer);
        }
        self.need("expected_revision", self.p.expected_revision.as_ref())?;
        self.save_with(make, |plan, save, check| match &*which.borrow() {
            Some(m) => (self.host).move_to(m, save, plan.answer.clone(), check),
            None => self.gone(from, &slug),
        })
    }

    /// The held version of a page as he may read it, with the one that counts, and the one the save was made from if it's still there.
    pub fn held_text(&self, source: &str, file: &File) -> Result<Option<Value>> {
        let slug = gbrain_pages::slug(&file.path);
        let text = |b: &Bytes| as_the_store(&String::from_utf8_lossy(&b.0)).into_owned();
        let held = file.bytes.as_ref().map(text);
        let owns = self.owns(&self.access(), source);
        // What takes a page away has its last text, and that doesn't say so if only the brain knew that the page is private.
        let goes = held.is_none() && !owns;
        let before = match &file.base {
            Base::Bytes(b) if !goes => Some(text(b)),
            _ => None,
        };
        let now = self.page(source, &slug)?;
        let is_there = self.host.file(source, &file.path)?.bytes.is_some();
        if !self.reads(source)
            || !owns
                && (held.iter().chain(&before).any(|t| !is_open(t))
                    || (is_there || goes) && now.is_none())
        {
            return Ok(None);
        }
        let seen = |text: String| self.seen(source, &text);
        let revision = now.as_ref().map(|n| revision(&n.seen));
        Ok(Some(
            json!({ "slug": slug, "held": held.map(seen), "before": before.map(seen), "now": now.map(|n| n.seen), "revision": revision }),
        ))
    }
}

/// Where a page has this passage: its first byte and the one after its last.
fn place_of(whole: &str, passage: &str) -> Option<(usize, usize)> {
    if let Some(at) = whole.find(passage) {
        return Some((at, at + passage.len()));
    }
    // Code that was cut at its functions has other blanks than its page, and a line above it that says where it is from, such as
    // `[Rust] src/lib.rs:12-40 function add`.
    let dense = |t: &str| -> (String, Vec<usize>) {
        let (mut text, mut places) = (String::new(), Vec::new());
        for (at, c) in t.char_indices().filter(|c| !c.1.is_whitespace()) {
            text.push(c);
            places.extend(std::iter::repeat_n(at, c.len_utf8()));
        }
        (text, places)
    };
    let (page, places) = dense(whole);
    let find = |t: &str| {
        let t = dense(t).0;
        let at = page.find(&t).filter(|_| !t.is_empty())?;
        let last = places[at + t.len() - 1];
        Some((places[at], last + whole[last..].chars().next()?.len_utf8()))
    };
    let (first, rest) = passage.split_once('\n').unwrap_or((passage, ""));
    if let Some(found) = find(passage) {
        return Some(found);
    }
    if says_where(first) {
        return find(rest);
    }
    // What not everybody may read is left out of a passage, so it may not be there in one piece. Then its first line says where it is, if only one does.
    let at = whole.find(first)?;
    let is_only = !whole[at + first.len()..].contains(first);
    let below = passage.matches('\n').count();
    let mut ends = whole[at..].match_indices('\n').map(|n| at + n.0);
    is_only.then(|| (at, ends.nth(below).unwrap_or(whole.len())))
}
fn says_where(line: &str) -> bool {
    line.starts_with('[')
        && line.split(' ').any(|word| {
            let lines = word.rsplit_once(':').and_then(|w| w.1.split_once('-'));
            let is_number = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
            lines.is_some_and(|(a, b)| is_number(a) && is_number(b))
        })
}

#[cfg(test)]
mod tests {
    use super::place_of;
    #[test]
    fn a_passage_is_found_where_its_page_has_it_or_nowhere() {
        let page = "# Notes\n\n}\n\nfn add() {\n\n    1\n}\n\n}\nfn sub() {\n    \u{e9}\n}\nend\n";
        let at = |passage: &str| place_of(page, passage).map(|(a, b)| &page[a..b]);
        assert_eq!(at("fn sub() {"), Some("fn sub() {"));
        assert_eq!(at("[Rust] src/lib.rs:5-8 function add\n\nfn add() {\n    1\n}"), Some("fn add() {\n\n    1\n}"));
        assert_eq!(at("}\nfn add() {\n    1\n}"), Some("}\n\nfn add() {\n\n    1\n}"));
        assert_eq!(at("[Rust] src/lib.rs:11-13 function sub\nfn sub() {\n\u{e9}\n}"), Some("fn sub() {\n    \u{e9}\n}"));
        // A part that not everybody may read was left out of it.
        assert_eq!(at("# Notes\nfn sub() {"), Some("# Notes\n"));
        for gone in ["}\nfn other() {", "[Rust] src/lib.rs:1-2 function gone\nfn gone()", "[Rust] src/lib.rs:1-2 function gone", "nothing"] {
            assert_eq!(at(gone), None, "{gone}");
        }
    }
}
