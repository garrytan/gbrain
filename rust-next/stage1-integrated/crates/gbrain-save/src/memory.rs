//! `remember` and `forget`: one row of a facts table for each.

use crate::commands::{Ask, Plan, Shown, hash, normal, notice, without_a_file};
use crate::facts::{
    FORGOTTEN, Fact, HOLDING, PRIVATE, REPLACED, as_read, facts, struck, with_fact,
};
use crate::page::revision;
use crate::{Result, refuse, time};
use gbrain_git::{Base, Bytes, File};
use gbrain_pages::Files;
use gbrain_pages::text::trim;
use gbrain_records::files::Pages;
use gbrain_records::row_num;
use gbrain_records::rows::{self, Loose, NewRow, Withdrawal};
use gbrain_records::store::Store;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const KINDS: [&str; 5] = ["fact", "event", "preference", "commitment", "belief"];
/// Who made a claim, and the note that says so at the end of its row. Without one it would be the user's own once the brain is made again from its
/// files. Whoever says nothing is an agent, as in today's GBrain.
const ORIGINS: [(&str, &str); 3] = [
    ("inferred", "origin: agent"),
    ("tool_output", "origin: outside text"),
    ("user_said", "origin: user, told to an agent"),
];
const PROVENANCE_MOST: usize = 500;
const PROTOCOL: u32 = 1;

/// Whom or what a fact is about, as far as the brain knows. It's never guessed from the words.
struct About {
    /// The page's name, or how one of the name he gave would be called if there is none or more than one. Empty: nobody.
    name: String,
    is_page: bool,
    /// Only in a copy: the page has no file that a fact could go into.
    has_no_file: bool,
    is_private: bool,
    /// The pages it could be.
    could_be: Vec<String>,
}
impl About {
    fn page(page: rows::Page) -> Self {
        Self {
            is_page: true,
            has_no_file: page.path.is_empty(),
            is_private: page.is_private(),
            name: page.slug,
            could_be: Vec::new(),
        }
    }
    fn nobody(name: String, could_be: Vec<String>) -> Self {
        Self {
            name,
            is_page: false,
            has_no_file: false,
            is_private: false,
            could_be,
        }
    }
}

/// Where a fact is that he may read.
struct Place {
    number: u64,
    /// `None`: it's on no page.
    page: Option<rows::Page>,
    /// The page with its file. A copied brain has facts and pages without one.
    file: Option<Shown>,
}
impl Place {
    fn is_private(&self) -> bool {
        self.page.as_ref().is_some_and(rows::Page::is_private)
    }
    /// Only the store has it. The file can say the same words in a row of its own.
    fn is_loose(&self, fact: &rows::Fact) -> bool {
        self.file.is_none() || !fact.in_file
    }
}

/// Whether the user said it or may have. An agent's own conclusion has a note that says so, in the file or in the database it was copied from.
fn is_said(fact: &rows::Fact) -> bool {
    let copied = fact.kept["postgres"].as_str().and_then(|row| serde_json::from_str::<Value>(row).ok());
    let origin = copied.as_ref().map_or(&fact.kept, |row| &row["write_origin"])["content_origin"].as_str();
    match &*fact.trust {
        "external_untrusted" => false,
        "agent_written" if copied.is_none() => origin == Some("user_said"),
        _ => !matches!(origin, Some("inferred" | "tool_output")),
    }
}

/// How a page of this name would be called.
fn called(given: &str) -> Option<String> {
    let slug = gbrain_pages::slug(given);
    let is_part = |p: &str| p.starts_with(|c: char| c.is_alphanumeric() || c == '_');
    (slug.len() <= 255 && slug.split('/').all(is_part)).then_some(slug)
}

/// A page that holds facts. Nobody has written it by hand.
fn holding(is_private: bool) -> &'static str {
    if is_private {
        "---\ntitle: Private facts\ntype: memory\nvisibility: private\ntrust_tier: agent_written\n---\n\n"
    } else {
        "---\ntitle: Facts without a page\ntype: memory\ntrust_tier: agent_written\n---\n\n"
    }
}

impl Ask<'_> {
    /// Only pages of the source the fact goes to: the name of one that others can't read would be written where they can.
    fn about(&self, source: &str) -> Result<About> {
        let Some(given) = self
            .p
            .entity
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
        else {
            return Ok(About::nobody(String::new(), Vec::new()));
        };
        // A new fact can't go to a page that has no file. One that is there already can still be put right.
        let on = |page: rows::Page| {
            if page.path.is_empty() && self.p.replaces.is_none() {
                return without_a_file(source, &page);
            }
            Ok(About::page(page))
        };
        if let Some(page) = self.without_file(source, given)? {
            return on(page);
        }
        if let Ok(slug) = normal(given)
            && let Some(p) = self.page_called(source, &slug)?
        {
            return on(p.page);
        }
        let now = self.host.store().snapshot()?;
        let mut pages = Vec::new();
        for number in (self.host.named)(given, &self.who.caller) {
            pages.extend(
                now.read_page(&self.who.caller, number)?
                    .filter(|p| p.source == source),
            );
        }
        if pages.len() == 1 {
            return on(pages.remove(0));
        }
        let could_be = pages.into_iter().map(|p| p.slug).collect();
        Ok(About::nobody(called(given).unwrap_or_default(), could_be))
    }

    /// The page for a private fact. A file that isn't read as a page would be in Git and in no answer.
    fn private_page(&self, source: &str, about: &str) -> Result<String> {
        let Some((folder, _)) = about.rsplit_once('/') else {
            return Ok(PRIVATE.into());
        };
        let on = format!("{folder}/{HOLDING}");
        let is_page = Files.slug(&format!("{on}.md")).as_ref() == Some(&on);
        let is_open = self.page(source, &on)?.is_some_and(|p| !p.is_private());
        Ok(if is_open || !is_page {
            PRIVATE.into()
        } else {
            on
        })
    }

    /// Where it goes if he hasn't said that others may read it: to a source of his own.
    fn where_to(&self) -> Result<String> {
        if self.p.source_id.is_some() || self.p.share == Some(true) || self.is_unnamed() {
            return self.target();
        }
        match self.own_target()? {
            Some(source) => Ok(source),
            None if self.has_own() => refuse(
                "invalid_params",
                "It isn't clear which of your sources this goes to. Nothing was saved.",
                self.where_he_can(&self.access()),
            ),
            None => {
                let shared = self.target()?;
                refuse(
                    "invalid_params",
                    format!(
                        "You have no source of your own, and everybody who may read the source {shared} would read this. Nothing was saved."
                    ),
                    format!(
                        "Pass share: true to save it in {shared}, if it may be read by all of them. Or pass source_id for another source."
                    ),
                )
            }
        }
    }

    pub fn remember(&self) -> Result<Value> {
        let Some(claim) = as_read(self.need("fact", self.p.fact.as_ref())?) else {
            return refuse(
                "invalid_params",
                "A fact between ~~ and ~~ would be read as one that was struck out. Nothing was saved.",
                "Leave the ~~ out.",
            );
        };
        let claim = claim.as_str();
        if claim.is_empty() {
            return refuse(
                "invalid_params",
                "The fact has no words. Nothing was saved.",
                "Pass fact with the words to remember.",
            );
        }
        let provenance = self.need("provenance", self.p.provenance.as_ref())?.trim();
        if provenance.chars().count() > PROVENANCE_MOST {
            return refuse(
                "invalid_params",
                format!("provenance is longer than {PROVENANCE_MOST} characters."),
                "Say in a few words where the fact is from.",
            );
        }
        let kind = self.p.kind.as_deref().unwrap_or("fact");
        if !KINDS.contains(&kind) {
            return refuse(
                "invalid_params",
                format!("{kind} is no kind of fact."),
                format!("Use one of {}.", KINDS.join(", ")),
            );
        }
        let origin = self.p.content_origin.as_deref().unwrap_or("inferred");
        let is_guess = self.p.content_origin.is_some() && origin != "user_said";
        let Some((_, origin)) = ORIGINS.iter().find(|o| o.0 == origin) else {
            return refuse(
                "invalid_params",
                format!("{origin} is no content_origin."),
                format!(
                    "Use one of {}, or leave it out.",
                    ORIGINS.map(|o| o.0).join(", ")
                ),
            );
        };
        let is_private = match self.p.visibility.as_deref() {
            None | Some("world") => false,
            Some("private") if self.p.share != Some(true) => true,
            Some("private") => {
                return refuse(
                    "invalid_params",
                    "share: true and visibility: private contradict each other. Nothing was saved.",
                    "Pass one of them.",
                );
            }
            Some(_) => {
                return refuse(
                    "invalid_params",
                    "visibility is private or world.",
                    "Correct visibility.",
                );
            }
        };
        let day =
            |name: &str, given: Option<&String>, read: &dyn Fn(&str) -> Option<String>| match given
            {
                None => Ok(String::new()),
                Some(text) => read(text).map_or_else(
                    || {
                        refuse(
                            "invalid_params",
                            format!("{name}: {text} is no date or time that can be used."),
                            "Use 2026-03-01 or 2026-03-01T10:30:00Z. ttl also takes 30d or 12h.",
                        )
                    },
                    Ok,
                ),
            };
        let from = day("valid_from", self.p.valid_from.as_ref(), &time::moment)?;
        let until = day("ttl", self.p.ttl.as_ref(), &|t| time::end(t, self.who.now))?;
        if !from.is_empty() && !until.is_empty() && !time::is_after(&until, &from) {
            return refuse(
                "invalid_params",
                format!("The fact would end {until}, before it begins {from}. Nothing was saved."),
                "ttl counts from now. Pass the end as a date after valid_from.",
            );
        }
        let replaces = self.p.replaces.as_ref().map(given).transpose()?;

        self.save(|| {
            let source = self.where_to()?;
            let about = self.about(&source)?;
            let all_private = self.is_all_private(&source);
            if all_private && (self.p.share == Some(true) || self.p.visibility.as_deref() == Some("world")) {
                return self.stays_closed(&source);
            }
            // The name of a private page would be in Git. With a file, that page has the fact.
            // What a folder rule covers is private before there is a page, and so is what would go to a page that a rule covers.
            let is_ruled = (!about.is_page || about.has_no_file) && {
                let access = self.access();
                [&*about.name, HOLDING].iter().any(|slug| access.is_closed(&source, slug))
            };
            let is_private = is_private || all_private || about.is_private && about.has_no_file || is_ruled;
            if is_private {
                self.check_private(&self.access(), &source)?;
            }
            // On an open page it would be read by all, and in Git.
            let apart = is_private && !self.is_whole_private(&source);
            let own = if about.is_page && !about.has_no_file { self.page(&source, &about.name)? } else { None };
            let on = match own {
                Some(p) if !apart || p.is_private() => about.name.clone(),
                _ if apart => self.private_page(&source, &about.name)?,
                _ => HOLDING.into(),
            };
            let on = on.as_str();
            let page = self.page(&source, on)?;
            let path = page.as_ref().map_or_else(|| self.host.path(&source, on), |p| Ok(p.path.clone()))?;
            let (old, base) = match &page {
                Some(p) => (p.file.clone(), p.newest.base.clone()),
                None if self.host.file(&source, &path)?.bytes.is_some() => {
                    return refuse("page_not_found", format!("{on} can't be used in the source {source}. Nothing was saved."), "Save it in another source.");
                }
                None => (holding(apart).to_owned(), Base::Nothing),
            };
            if apart && page.as_ref().is_some_and(|p| !p.is_private()) {
                return refuse("visibility_not_applied", format!("The page {on} should be private and isn't. Nothing was saved."), format!("Set visibility: private on {on} with edit_page, then try again."));
            }
            let is_apart = page.as_ref().map_or(apart, Shown::is_private);
            // Read back from the table, `people/müller` would be `people/muller`, and that can be somebody else.
            let can_say = gbrain_pages::slug(&about.name) == about.name;
            let entity = if on == about.name || on == PRIVATE || !can_say { String::new() } else { about.name.clone() };
            let new = Fact {
                row: 0,
                claim: claim.into(),
                kind: kind.into(),
                visibility: if is_private { "private" } else { "world" }.into(),
                valid_from: from.clone(),
                valid_until: until.clone(),
                source: provenance.into(),
                context: (*origin).into(),
                entity: entity.clone(),
                active: true,
            };
            let mut answer = json!({
                "id": null, "status": "inserted", "entity_slug": if about.name.is_empty() { Value::Null } else { about.name.clone().into() }, "page": on,
                "visibility": self.visibility(&source, is_private || is_apart), "valid_until": if until.is_empty() { Value::Null } else { until.clone().into() }, "protocol_version": PROTOCOL,
            });
            let said = json!({ "page": on, "claim": claim, "entity": entity, "visibility": new.visibility });
            let now = self.host.store().snapshot()?;
            let whom = if on == about.name { on } else { &entity };
            let is_gone = |to: &str| now.unchecked().would_be_withdrawn(&source, whom, to, claim);
            if is_gone(&new.visibility)? || is_gone(readers(&new.visibility, is_apart))? {
                return refuse(
                    "invalid_params",
                    "fact_withdrawn: somebody asked to forget exactly this in this source. Nothing was saved.",
                    "If it's true after all, say it in other words. Capitals and punctuation make no difference, not even a minus sign. To attach a fact to somebody, don't forget it: call remember with entity, and with its id in replaces.",
                );
            }
            let mut gone = match &replaces { Some(id) => Some((id, self.fact(id)?)), None => None };
            // A guess or the text of a tool doesn't end what somebody said, as in today's GBrain.
            let beside = gone.take_if(|(_, (gone, _))| is_guess && gone.expired_at.is_empty() && (is_said(gone) || *origin == ORIGINS[1].1 && gone.trust != "external_untrusted")).map(|(id, _)| id);
            // An id that was mixed up ends what is still true of somebody else.
            let of_another = match &gone {
                Some((id, (gone, _))) if trim(&gone.text) != claim => now.read_page(&self.who.caller, gone.about)?.filter(|p| p.slug != about.name).map(|p| (id.to_string(), p.slug, gone.text.clone())),
                _ => None,
            };
            let is_over = |f: &Fact| time::instant(&f.valid_until).is_some_and(|end| end <= i64::try_from(self.who.now).unwrap_or(i64::MAX));
            let has_it = |f: &Fact| f.active && f.claim == new.claim && f.entity == new.entity && f.visibility == new.visibility;
            if gone.is_none() && page.is_some() && self.unsaid(&source, facts(&old))?.iter().any(|f| has_it(f) && !is_over(f)) {
                let id = self.id_of(&source, &said)?;
                answer["id"] = id.into();
                answer["status"] = "duplicate".into();
                answer["status_text"] = "already knew this".into();
                answer["page_revision"] = revision(&self.seen(&source, &old)).into();
                return Ok(Plan { source, files: Vec::new(), is_private, loose: None, answer });
            }
            // Said before, and now it's told what it corrects. A second row would be no fact of its own, and what ended would name it.
            let same = |f: &Fact| has_it(f) && f.source == new.source && f.valid_until == until && (from.is_empty() || f.valid_from == from);
            let said_before = match &gone {
                Some((_, (gone, _))) if page.is_some() && trim(&gone.text) != claim => self.unsaid(&source, facts(&old))?.into_iter().find(same),
                _ => None,
            };
            let from = said_before.as_ref().map_or(&from, |f| &f.valid_from);
            let (mut text, row) = match &said_before {
                Some(f) => (old.clone(), f.row),
                None => self.unsaid(&source, with_fact(&old, &new))?,
            };
            let (mut files, mut loose, mut older) = (Vec::new(), None, None);
            if let Some((id, (gone, was))) = gone {
                if gone.source != source {
                    return refuse("invalid_params", format!("Fact {id} is in the source {}, and this one would go to {source}. Nothing was saved.", gone.source), format!("Pass source_id: {}.", gone.source));
                }
                let one_is_private = || refuse(
                    "invalid_params",
                    format!("Of fact {id} and this one, only one is private, and what is private goes into no commit. So one save can't change both. Nothing was saved."),
                    format!("Save it without replaces, then forget {id}."),
                );
                let is_loose = was.is_loose(&gone);
                if let Some(page) = was.file.as_ref().filter(|_| !is_loose)
                    && self.host.stays_here(&source, &page.path)?
                    && let Some(there) = self.host.text_in_git(&source, &page.path)?
                    && facts(&String::from_utf8_lossy(&there)).is_ok_and(|all| all.iter().any(|f| f.active && f.claim == trim(&gone.text)))
                {
                    older = Some(page.path.clone());
                }
                match was.file {
                    // Its page's file goes on as it is. A row there with the same words is a fact of its own.
                    _ if is_loose => {
                        let was_private = was.page.is_some_and(|p| p.is_private()) || gone.visibility == "private";
                        if was_private != (is_private || is_apart) && !all_private && !self.is_whole_private(&source) {
                            return one_is_private();
                        }
                        if !gone.expired_at.is_empty() || gone.superseded_by != 0 {
                            return refuse("not_found", format!("Fact {id} has ended already. Nothing was changed."), "Recall it again to see what took its place, or save this one without replaces.");
                        }
                        let same = said_twice(&source, &path, &text).get(&row).copied().unwrap_or(0);
                        loose = Some(Loose { facts: self.loose_like(id, &gone)?, by: Some(NewRow { path: path.clone(), row, same }) });
                    }
                    Some(was) if was.path == path => {
                        text = self.without(&source, &text, id, &gone, (Some(row), from), &format!("{REPLACED}{row}"))?;
                    }
                    Some(was) if was.is_private() != is_apart && !self.is_whole_private(&source) => return one_is_private(),
                    Some(was) => {
                        // Without its name: that page can be kept out of Git by the time this one goes there.
                        let text = self.without(&source, &was.file, id, &gone, (None, from), "superseded by a fact on another page")?;
                        files.push(File { path: was.path, bytes: Some(Bytes(text.into_bytes())), base: was.newest.base, from: None });
                    }
                    None => {}
                }
                answer["status"] = "superseded".into();
                answer["replaced"] = id.clone().into();
            }
            answer["page_revision"] = revision(&self.seen(&source, &text)).into();
            answer["status_text"] = format!("remembered in the source {source}, on {on}").into();
            answer["fact"] = said;
            let mut notices = Vec::new();
            if let Some(path) = older {
                notices.push(notice("still_current_in_git", &format!("{path} isn't saved to Git any more, and the older text that Git has of it still says that the replaced fact is current. Another brain on this repository goes on giving it. To end it there too, take the file out of Git: `git rm --cached -- '{path}'` in the source's folder, and commit that. The page stays here. A brain that has the page already keeps it: use `forget` there.")));
            }
            if let Some((id, slug, text)) = of_another {
                notices.push(notice("replaced_fact_of_another", &format!("Fact {id}, \"{}\", has ended, and it was about {slug}, not what this one is about. If that was the wrong id, save it again: call remember with its words and entity: {slug}.", trim(&text))));
            }
            if let Some(id) = beside {
                notices.push(notice("replaced_fact_stays", &format!("Fact {id} stays beside this one: the user may have said it, or it's trusted more. If the user says that this one replaces it, call remember again with the same words, content_origin: user_said and replaces: {id}.")));
            }
            let given = self.p.entity.as_deref().map_or("", str::trim);
            if given.is_empty() {
                answer["warnings"] = json!(["NO_ENTITY"]);
                answer["hint"] = "It's saved, and attached to nobody. Pass entity if it's about a person, a company or a project, so that it's found with them.".into();
            } else if about.is_page && !can_say {
                notices.push(notice("entity_not_attached", &format!("The fact is saved on {on}, and only its own words say that it's about {given}: no table in a file can name the page {}.", about.name)));
            } else if entity.is_empty() && on != about.name {
                notices.push(notice("entity_not_attached", &format!("The fact is saved on {on}, and only its own words say that it's about {given}: a private fact is attached only to what is in a folder, such as people/alice-example.")));
            } else if !about.could_be.is_empty() {
                notices.push(notice("entity_ambiguous", &format!("More than one page is called {given}: {}. The fact is saved on {on} under that name. To attach it to one of them, call remember again with that page as entity and this fact in replaces.", about.could_be.join(", "))));
            } else if !about.is_page {
                notices.push(notice("entity_page_missing", &format!("The source {source} has no page {given} that you can read. The fact is saved on {on} under that name.")));
            }
            if !notices.is_empty() {
                answer["notices"] = notices.into();
            }
            files.push(File { path, bytes: Some(Bytes(text.into_bytes())), base, from: None });
            Ok(Plan { source, files, is_private, loose, answer })
        })
    }

    pub fn forget(&self) -> Result<Value> {
        let id = match (&self.p.fact_id, &self.p.id) {
            (Some(a), Some(b)) if given(a)? != given(b)? => {
                return refuse(
                    "invalid_params",
                    "fact_id and id name two facts.",
                    "Pass one of them.",
                );
            }
            (Some(id), _) | (None, Some(id)) => given(id)?,
            (None, None) => {
                return refuse(
                    "invalid_params",
                    "forget needs fact_id.",
                    "Pass the id that remember or recall gave.",
                );
            }
        };
        let reason = self
            .p
            .reason
            .as_deref()
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .unwrap_or("memory withdrawn");
        self.save(|| {
            let (fact, place) = self.fact(&id)?;
            let source = fact.source.clone();
            if let Some(named) = self.p.source_id.as_ref().filter(|s| **s != source) {
                return refuse(
                    "not_found",
                    format!("The source {named} has no fact {id}. Nothing was forgotten."),
                    "Leave the source out: the id alone names the fact. recall gives the ids of a source.",
                );
            }
            let on = place.page.as_ref().map(|p| &p.slug);
            let mut answer = json!({ "id": id, "reason": reason, "expired": true, "page": on, "protocol_version": PROTOCOL });
            let is_private = place.is_private();
            let is_loose = place.is_loose(&fact);
            // It stays forgotten in every copy of the notes, and in a brain that is made again from them.
            let now = self.host.store().snapshot()?;
            // Its page can have another name since, and somebody else the old one.
            let named = now.read_page(&self.who.caller, fact.about)?.map(|p| p.slug);
            let about = match &named {
                Some(name) if !fact.subject.is_empty() => name,
                _ if fact.subject.is_empty() => "*",
                _ => &fact.subject,
            };
            let gone = Withdrawal::of(&source, readers(&fact.visibility, is_private), about, &fact.text, &time::today(self.who.now));
            let why = format!("{FORGOTTEN} {reason}");
            // If he can't read the page any more and its old name is somebody else's now, only what is on this page about it goes.
            let is_his = now.unchecked().withdraws(&gone, &fact)?;
            let goes = |f: &rows::Fact| if is_his { now.unchecked().withdraws(&gone, f) } else { Ok(f.about == fact.about && f.subject == fact.subject) };
            let mut files = Vec::new();
            if let Some(page) = place.file {
                let text = self.without_all(&page, &gone, &goes, &why)?;
                if fact.expired_at.is_empty() && !is_loose && text == page.file {
                    return refuse("not_found", format!("Fact {id} isn't in the facts table of its page any more. Nothing was changed."), "Read the page, and change its text with edit_page if it still says so.");
                }
                answer["revision"] = revision(&self.seen(&source, &text)).into();
                // With a private page's file in it, all of the save stays where that page is.
                if text != page.file || is_private {
                    files.push(File { path: page.path, bytes: Some(Bytes(text.into_bytes())), base: page.newest.base, from: None });
                }
            }
            let mut notices = Vec::new();
            if let Some(page) = place.page.as_ref().filter(|p| p.path.is_empty())
                && let Some(body) = now.read_body(&self.who.caller, place.number)?
                && [&body.truth, &body.timeline].iter().any(|t| t.contains(trim(&fact.text)))
            {
                notices.push(notice("page_still_says_it", &format!("The page {} still has these words in its text. It came into this copy without a file, so its text can't be changed here.", page.slug)));
            }
            // The words may be on other pages too. One that is private where this one isn't, or the other way round, can't be in the same save.
            let on = if is_his { now.unchecked().facts_withdrawn_by(&gone)? } else { Vec::new() };
            let on: BTreeSet<u64> = on.iter().map(|f| f.1.page).filter(|p| *p != place.number).collect();
            for other in on {
                let Some(p) = now.read_page(&self.who.caller, other)? else { continue };
                if p.path.is_empty() { continue }
                let Some(p) = self.page(&source, &p.slug)?.filter(|p| p.is_private() == is_private) else { continue };
                match self.without_all(&p, &gone, &goes, &why) {
                    Ok(text) if text != p.file => files.push(File { path: p.path, bytes: Some(Bytes(text.into_bytes())), base: p.newest.base, from: None }),
                    _ => (),
                }
            }
            // Nobody can say whom it was about, so it's taken for everybody. A page that he can't read is none to him.
            if named.is_none() && !fact.subject.contains('/') {
                notices.push(notice("forgotten_everywhere", &format!("This fact was attached to no page. So the same words are forgotten everywhere in the source {source}, also about others.")));
            }
            if !notices.is_empty() {
                answer["notices"] = notices.into();
            }
            if is_his && !now.unchecked().is_withdrawn_in_file(&gone)? {
                files.push(File { path: gone.path(), bytes: Some(Bytes(gone.text().into_bytes())), base: Base::Nothing, from: None });
            }
            // The withdrawal takes away what it's about by now. This is the one that he named.
            let number = number_of(self.host.store(), &id).map_or(0, u64::from);
            let loose = is_loose.then(|| Loose { facts: vec![number], by: None });
            Ok(Plan { source, files, is_private, loose, answer })
        })
    }

    /// What `correct` has to know of a fact to put the right one in its place: the same source, about the same, for the same readers.
    pub fn where_a_fact_is(&self) -> Result<Value> {
        let id = given(self.p.fact_id.as_ref().unwrap_or(&Value::Null))?;
        let (fact, place) = self.fact(&id)?;
        let about = self.host.store().snapshot()?;
        let about = about.read_page(&self.who.caller, fact.about)?;
        let is_private = place.is_private() || fact.visibility == "private";
        Ok(json!({
            "source_id": fact.source.clone(), "about": about.map_or(fact.subject, |p| p.slug), "is_current": fact.expired_at.is_empty(),
            "visibility": self.visibility(&fact.source, is_private), "is_private": is_private,
        }))
    }

    /// This fact and those that only the store has and that say the same, in the same place, about the same and to the same readers.
    fn loose_like(&self, id: &str, fact: &rows::Fact) -> Result<Vec<u64>> {
        let number = number_of(self.host.store(), id).map_or(0, u64::from);
        let all = Withdrawal::of(&fact.source, &fact.visibility, "*", &fact.text, "");
        let now = self.host.store().snapshot()?;
        let mut all = now.unchecked().facts_withdrawn_by(&all)?;
        all.retain(|(n, f)| {
            *n != number
                && (f.page, f.about, &f.subject, &f.on) == (fact.page, fact.about, &fact.subject, &fact.on)
                && trim(&f.text) == trim(&fact.text)
                && (!f.in_file || fact.in_file)
                && f.expired_at.is_empty()
                && f.superseded_by == 0
        });
        Ok([number].into_iter().chain(all.into_iter().map(|f| f.0)).collect())
    }
    /// A fact he may read, and where it is.
    fn fact(&self, id: &str) -> Result<(rows::Fact, Place)> {
        let now = self.host.store().snapshot()?;
        let number = number_of(self.host.store(), id).map_or(0, u64::from);
        let found = now
            .read_fact(&self.who.caller, number)?
            .filter(|f| fact_id(self.host.store(), number, f) == id);
        let on = found
            .as_ref()
            .map(|f| now.read_page(&self.who.caller, f.page))
            .transpose()?
            .flatten();
        let Some(fact) = found.filter(|f| f.page == 0 || on.is_some()) else {
            return refuse(
                "not_found",
                format!(
                    "There is no fact {id}: it was forgotten already, or you can't read it. Nothing was changed."
                ),
                "Take the id from a fresh answer of remember or recall. After a brain is rebuilt, facts have new ids.",
            );
        };
        let place = |page, file| Place {
            number: fact.page,
            page,
            file,
        };
        let Some(page) = on.filter(|p| !p.path.is_empty()) else {
            let page = now.read_page(&self.who.caller, fact.page)?;
            return Ok((fact.clone(), place(page, None)));
        };
        match self.page(&page.source, &page.slug)? {
            Some(shown) => Ok((fact.clone(), place(Some(page), Some(shown)))),
            None => refuse(
                "not_found",
                format!("The page of fact {id} is gone. Nothing was changed."),
                "Recall it again.",
            ),
        }
    }
    /// The page's file with every row marked whose fact `goes`, also those that another fact had replaced before.
    fn without_all(
        &self,
        page: &Shown,
        gone: &Withdrawal,
        goes: &dyn Fn(&rows::Fact) -> gbrain_records::store::Result<bool>,
        why: &str,
    ) -> Result<String> {
        let now = self.host.store().snapshot()?;
        let now = now.unchecked();
        let (mut taken, mut left) = (Vec::new(), Vec::new());
        for id in now.facts_of(page.number)? {
            if let Some(f) = now.get::<rows::Fact>(id, 0)?
                && f.page == page.number
                && gone.is_of(&f.text)
            {
                let is_read_so = readers(&f.visibility, page.is_private()) == gone.visibility;
                let all = if is_read_so && goes(&f)? { &mut taken } else { &mut left };
                all.push(f);
            }
        }
        let has = |n: u64, all: &[rows::Fact]| all.iter().any(|f| f.in_file && row_num(&f.kept) == Some(n));
        let rows = self.unsaid(&page.source, facts(&page.file))?;
        let first = said_twice(&page.source, &page.path, &page.file);
        let is_it = |r: &Fact| {
            let n = first.get(&r.row).copied().unwrap_or(r.row);
            if has(n, &taken) || has(n, &left) {
                return has(n, &taken);
            }
            let about = gbrain_pages::slug(&r.entity);
            let says_it = |f: &rows::Fact| {
                let is_about = match &*about {
                    "" => f.about == page.number || f.subject.is_empty(),
                    about => f.subject == about,
                };
                r.visibility == f.visibility && is_about
            };
            taken.iter().any(says_it) && !left.iter().any(says_it)
        };
        let mut text = page.file.clone();
        for r in &rows {
            if gone.is_of(&r.claim) && is_it(r) {
                let end = if r.valid_until.is_empty() {
                    &gone.withdrawn_on
                } else {
                    &r.valid_until
                };
                text = struck(&text, r.row, end, why)?;
            }
        }
        Ok(text)
    }
    /// The page with this fact struck out, and every other row that says the same to the same readers. `new` is the fact that
    /// replaces it, with its row if that is on this page, and when it begins.
    fn without(
        &self,
        source: &str,
        file: &str,
        id: &str,
        fact: &rows::Fact,
        (new, begins): (Option<u64>, &str),
        why: &str,
    ) -> Result<String> {
        let mut all = self.unsaid(source, facts(file))?;
        all.retain(|f| {
            f.active
                && new != Some(f.row)
                && f.claim == trim(&fact.text)
                && f.visibility == fact.visibility
        });
        if all.iter().any(|f| f.entity != all[0].entity) {
            all.retain(|f| gbrain_pages::slug(&f.entity) == fact.subject);
        }
        if all.is_empty() {
            return refuse(
                "not_found",
                format!(
                    "Fact {id} isn't in the facts table of its page any more. Nothing was changed."
                ),
                "Read the page, and change its text with edit_page if it still says so.",
            );
        }
        all.iter().try_fold(file.to_owned(), |text, f| {
            let end = time::replaced(&f.valid_from, &f.valid_until, begins, self.who.now);
            struck(&text, f.row, &end, why)
        })
    }

    /// The id of a fact that was saved.
    pub fn id_of(&self, source: &str, said: &Value) -> Result<Option<String>> {
        let now = self.host.store().snapshot()?;
        let text = |name: &str| said[name].as_str().unwrap_or_default();
        let Some(page) = now.unchecked().page_at(source, text("page"))? else {
            return Ok(None);
        };
        let entity = gbrain_pages::slug(text("entity"));
        let mut found = None;
        for id in now.unchecked().facts_of(page)? {
            let Some(f) = now
                .read_fact(&self.who.caller, id)?
                .filter(|f| f.page == page && trim(&f.text) == text("claim"))
            else {
                continue;
            };
            let about = now.read_page(&self.who.caller, f.about)?.map(|p| p.slug);
            if entity.is_empty() || f.subject == entity || about.as_ref() == Some(&entity) {
                let is_his = f.visibility == text("visibility");
                found = found.max(Some((is_his, f.expired_at.is_empty(), id, fact_id(self.host.store(), id, &f))));
            }
        }
        Ok(found.map(|f| f.3))
    }
}

/// The open rows that say the same as an earlier one, each with the number of that. The two are one fact here.
fn said_twice(source: &str, path: &str, file: &str) -> BTreeMap<u64, u64> {
    let read = Files.read(source, path, file.as_bytes()).ok().flatten();
    let merged = read.map(|t| t.content.merged).unwrap_or_default();
    merged.into_iter().filter_map(|(f, _, first)| Some((row_num(&f.kept)?, first))).collect()
}
/// Who could read a fact, for the withdrawal of it. On a private page that was only its owner, whatever the fact's row says, so nobody else can find out about it.
fn readers(visibility: &str, is_page_private: bool) -> &str {
    if is_page_private {
        "private"
    } else {
        visibility
    }
}
/// The store numbers facts anew when it's made again from Git. So an id says too what the fact says, and an old one never hits another.
/// The number itself would tell how many facts others saved, so it's mixed with what only this store knows.
pub fn fact_id(store: &Store, number: u64, fact: &rows::Fact) -> String {
    let said = hash(&[&fact.source, &fact.subject, fact.text.trim()]);
    // The store has room for far fewer facts.
    let number = mixed(store.made(), number as u32, false);
    format!("{number:08x}-{}", &said[..6])
}
/// The number of the fact with this id, if the store still has it: whoever uses it checks that with `fact_id`.
pub fn number_of(store: &Store, id: &str) -> Option<u32> {
    let (number, _) = id.split_once('-')?;
    Some(mixed(store.made(), u32::from_str_radix(number, 16).ok()?, true))
}
/// Every number becomes another one, and `back` gives it again (a Feistel network).
fn mixed(key: u128, number: u32, back: bool) -> u32 {
    let (mut left, mut right) = ((number >> 16) as u16, number as u16);
    for step in 0..8 {
        let round = if back { 7 - step } else { step };
        let by = hash(&["fact", &format!("{key:x} {round} {right}")]);
        (left, right) = (right, left ^ u16::from_str_radix(&by[..4], 16).unwrap_or_default());
    }
    u32::from(right) << 16 | u32::from(left)
}
fn given(id: &Value) -> Result<String> {
    let text = id
        .as_str()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    text.map_or_else(
        || {
            refuse(
                "not_found",
                format!("{id} is no fact's id. Nothing was changed."),
                "Pass the id as remember or recall gave it, as text.",
            )
        },
        Ok,
    )
}
