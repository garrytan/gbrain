//! The repositories that a brain follows: which they are, a new one, and what is new in them. For the host only.

use crate::brain::{Brain, SOURCES, keep, listed};
use crate::records::Records;
use gbrain_records::access::is_id;
use gbrain_records::load::COPIED_AT;
use gbrain_records::rows::{Body, Change, Page, Source, Version};
use gbrain_records::store::{Called, Error, Result};
use gbrain_sources::{Place, Push};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

/// The list of them is changed by one at a time.
static LISTING: Mutex<()> = Mutex::new(());
/// Files that can't be read are named up to so many.
const NAMED_MOST: usize = 20;

fn refuse<T>(why: String) -> Result<T> {
    Err(Error::Refused(why))
}

impl Brain {
    fn followed(&self) -> Result<&gbrain_sources::Brain> {
        match &self.records {
            Records::Followed(brain) => Ok(brain),
            Records::Loaded(_) => refuse("no_sources: this brain was made without repositories, so it can't follow any".into()),
        }
    }
    fn row(&self, source: &str) -> Option<Source> {
        self.records.store().newest().access.sources.iter().find(|s| s.id == source).cloned()
    }

    fn is_open(&self, source: &str) -> bool {
        self.row(source).is_some_and(|r| !r.owner_only && r.private_to.is_empty() && r.readers.is_empty() && r.owners.is_empty() && !r.all_private)
    }

    /// Follows one more repository from now on. `open`: everybody in the brain reads what isn't private in it, and otherwise the brain's owner alone. Who
    /// reads a source that the brain knows already stays as it was. The same again changes nothing. `is_older`: the folder may be an older copy of the one the
    /// brain's pages are from, and those it doesn't have go away.
    pub fn add_source(&self, dir: &Path, place: &Place, open: bool, is_older: bool) -> Result<Value> {
        let brain = self.followed()?;
        let id = &place.source;
        if !is_id(id) {
            return refuse(format!("invalid_source: {id} is no name for a source"));
        }
        if !place.root.is_absolute() {
            return refuse("relative_path: the engine needs the whole path of the folder".into());
        }
        let _one = LISTING.lock().unwrap_or_else(PoisonError::into_inner);
        let there = brain.place(id).ok();
        if let Some(there) = &there {
            let is_same = there.root.canonicalize()? == place.root.canonicalize()? && there.branch == place.branch && there.push == place.push;
            if !is_same {
                let sent = if there.push == Push::Never { "stay on this machine" } else { "are pushed" };
                return refuse(format!("source_exists: {id} is the branch {} of {} already, and its commits {sent}", there.branch, there.root.display()));
            }
        }
        // What can't be followed is refused before anything is written down.
        let new = if there.is_none() { Some(brain.ready(place, is_older)?) } else { None };
        if is_older && new.is_none() {
            brain.goes_on_from_older(id)?;
        }
        // A copy has the folders inside its own by their short names there.
        let mut all: Vec<Place> = listed(SOURCES, &std::fs::read(dir.join(SOURCES))?)?;
        let root = |p: &Place| dir.join(&p.root).canonicalize().ok();
        let is_listed = |p: &Place| p.source == *id && root(p) == root(place) && p.branch == place.branch && p.push == place.push;
        if !all.iter().any(is_listed) {
            all.retain(|p| p.source != *id);
            all.push(place.clone());
            keep(dir, SOURCES, &serde_json::to_vec_pretty(&all)?)?;
        }
        // Until it's known who reads them, only the command line on this machine reads its pages.
        if self.row(id).is_none() {
            self.save(&Change::PutSource(Source { id: id.clone(), owner_only: !open, ..Source::default() }), &BTreeMap::new())?;
        }
        // Last: nobody saves into a source that the next start wouldn't know.
        if let Some(new) = new {
            brain.follow(new)?;
        }
        Ok(json!({ "added": there.is_none(), "open": self.is_open(id) }))
    }

    /// `archived` hides a source from every search, and its files and pages stay. `open`: everybody in the brain reads what isn't private in it, or else the
    /// owner alone.
    pub fn change_source(&self, source: &str, archived: Option<bool>, open: Option<bool>) -> Result<Value> {
        let _one = LISTING.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(was) = self.row(source) else {
            return refuse(format!("source_not_found: there is no source {source}"));
        };
        if open.is_some() && (!was.private_to.is_empty() || !was.owners.is_empty() || !was.readers.is_empty() || was.all_private) {
            return refuse(format!("limited_source: somebody set for {source} who reads it, by name or all of it as private, and that stays"));
        }
        let is = Source { archived: archived.unwrap_or(was.archived), owner_only: open.map_or(was.owner_only, |o| !o), ..was.clone() };
        let changed = is != was;
        if changed {
            self.save(&Change::PutSource(is), &BTreeMap::new())?;
        }
        Ok(json!({ "changed": changed }))
    }

    /// The pages of a source that a service fills: those that name something elsewhere in one of the fields `of`, also the deleted ones, each with these
    /// fields and those of `with`. In a brain that was copied, `was` is what the old one knew of the source or the page, and `was_service` whether a service
    /// has ever written the page there. `first` is, for each field of `of`, the oldest record of the page that has what the page has in it: what wrote that
    /// one in the old brain, the names in its header, and with `lead` how its text begins. With `slug` it's only the pages of
    /// that name, with whether each is still as it was copied, and the text that a service wrote there last, if somebody has changed it there since. A page
    /// that was deleted before the copy was made has no file, so it comes with its text.
    pub fn filled(&self, source: &str, of: &[String], with: &[String], lead: bool, slug: Option<&str>) -> Result<Value> {
        let now = self.records.now()?;
        let was = |kept: &Value, only: Option<&[&str]>| {
            let row = kept["postgres"].as_str().and_then(|row| serde_json::from_str::<Value>(row).ok())?;
            Some(only.map_or_else(|| row.clone(), |only| only.iter().map(|k| ((*k).to_string(), row[*k].clone())).collect()))
        };
        let by_service = |was: &Value| was["write_origin"]["channel"].as_str().is_some_and(|c| c.starts_with("connector:") && !c.contains("receipts"));
        let mut all = Vec::new();
        let mut see = |number: u32, p: Page| {
            if p.source != source || slug.is_some_and(|s| p.slug != s) || !of.iter().any(|k| p.frontmatter[k].is_string()) {
                return Ok(());
            }
            let fields: serde_json::Map<_, _> = of.iter().chain(with).filter_map(|k| Some((k.clone(), p.frontmatter.get(k)?.clone()))).collect();
            let mut said = json!({
                "slug": p.slug, "type": p.kind, "title": p.title, "deleted": p.deleted_at.is_some(), "fields": fields,
                "was": was(&p.kept, Some(&["write_origin", "content_author", "content_author_hash", "content_hash", "deleted_at", "version_history_gap_at"])),
            });
            let of_service = |v: &Version| was(&v.kept, None).is_some_and(|w| by_service(&w));
            let versions = now.versions(number)?;
            said["was_service"] = (by_service(&said["was"]) || versions.iter().any(of_service)).into();
            let is_copied = was(&p.kept, None).is_some();
            let record = |was: Option<Value>, header: &Value, truth: &str| {
                let lead: String = truth.chars().take(if lead { 4000 } else { 0 }).collect();
                let channel = was.map_or(if is_copied { "here".into() } else { Value::Null }, |w| w["write_origin"]["channel"].clone());
                json!({ "channel": channel, "header": header.as_object().map(|h| h.keys().collect::<Vec<_>>()).unwrap_or_default(), "lead": lead })
            };
            // Only the text that was copied has a record of who wrote it, and only for what its header named then: until the first change of the text
            // here it's the page's, and then the first version's that has no record of its own. Whatever else a copied page names was added `here`.
            let (copied, first_here) = (was(&p.kept, None), versions.iter().position(|v| was(&v.kept, None).is_none()));
            let mut first = serde_json::Map::new();
            for k in of.iter().filter(|k| p.frontmatter[k.as_str()].is_string()) {
                let id = &p.frontmatter[k.as_str()];
                let copied = || copied.clone().filter(|w| w["frontmatter"][k.as_str()] == *id);
                first.insert(k.clone(), match versions.iter().position(|v| v.frontmatter[k.as_str()] == *id) {
                    Some(n) => record(was(&versions[n].kept, None).or_else(|| copied().filter(|_| first_here == Some(n))), &versions[n].frontmatter, &versions[n].truth),
                    None => {
                        let text = if lead { now.body(number.into())?.truth } else { String::new() };
                        record(copied().filter(|_| first_here.is_none()), &p.frontmatter, &text)
                    }
                });
            }
            said["first"] = first.into();
            if slug.is_some() {
                let as_copied = p.updated_lsn <= COPIED_AT;
                said["as_copied"] = as_copied.into();
                if as_copied && p.deleted_at.is_some() {
                    let body = now.body(number.into())?;
                    said["text"] = json!({ "frontmatter": p.frontmatter, "compiled_truth": body.truth, "timeline": body.timeline, "tags": p.kept["rows"]["tags"] });
                }
                said["versions"] = versions.len().into();
                said["last"] = json!(versions.iter().rev().find(|v| of_service(v)).map(|v| json!({ "title": v.title, "frontmatter": v.frontmatter, "compiled_truth": v.truth })));
            }
            all.push(said);
            Ok(())
        };
        // A sync asks for each page that came, and going through a brain of a million pages takes seconds.
        match slug {
            _ if of.is_empty() => {}
            Some(slug) => now.called(source, slug)?.into_iter().try_for_each(|(number, p)| see(number, p))?,
            None => now.each_page(see)?,
        }
        let kept = self.row(source).map(|r| r.kept).unwrap_or_default();
        Ok(json!({ "was": was(&kept, None), "beside": kept["rows"]["google"], "pages": all }))
    }
    /// Whether a page with this hash, or of an item with this mark, was purged here or in the brain that this one was copied from.
    pub fn were_purged(&self, source: &str, hashes: &[String]) -> Result<Vec<bool>> {
        let now = self.records.store().snapshot()?;
        hashes.iter().map(|h| now.unchecked().is_purged(source, h)).collect()
    }
    /// What the page said before, the newest first, and then what deleted ones of its name did: one that is brought back begins without its versions. Without the
    /// `back` newest: about 4 MB at once, and in `next` how many are known then, if there are more.
    pub fn saved_text(&self, source: &str, slug: &str, back: usize) -> Result<Value> {
        let now = self.records.store().snapshot()?;
        let Some(page) = now.unchecked().page_meant(source, slug, true)? else {
            return Ok(json!({ "texts": [], "next": null }));
        };
        let mut gone = Vec::new();
        for (id, _) in now.unchecked().called(source, slug)?.into_iter().filter(|(id, how)| *how == Called::Deleted && *id != page) {
            gone.extend(now.unchecked().get::<Page>(id, 0)?.map(|p| (p.updated_lsn, id, p)));
        }
        gone.sort_by_key(|(at, id, _)| Reverse((*at, *id)));
        let (mut texts, mut room, mut skip) = (Vec::new(), 4 << 20, back);
        for (id, was) in std::iter::once((page, None)).chain(gone.into_iter().map(|(_, id, p)| (id, Some(p)))) {
            let last = match was {
                Some(p) => now.unchecked().get::<Body>(id, 0)?.map(|b| (p.title, p.frontmatter, b.truth, true)),
                None => None,
            };
            let versions = now.unchecked().children::<Version>(id)?;
            let versions = versions.into_iter().rev().map(|(_, v)| (v.was_deleted(), v)).map(|(deleted, v)| (v.title, v.frontmatter, v.truth, deleted));
            for (title, frontmatter, truth, deleted) in last.into_iter().chain(versions) {
                if skip > 0 {
                    skip -= 1;
                    continue;
                }
                if room == 0 {
                    return Ok(json!({ "next": back + texts.len(), "texts": texts }));
                }
                room = usize::saturating_sub(room, truth.len());
                texts.push(json!({ "title": title, "frontmatter": frontmatter, "truth": truth, "deleted": deleted }));
            }
        }
        Ok(json!({ "texts": texts, "next": null }))
    }

    /// Every source, whoever may read it, and how it's doing.
    pub fn all_sources(&self) -> Result<Value> {
        let (now, access) = (self.records.now()?, self.records.store().newest().access.clone());
        let mut pages = BTreeMap::<String, usize>::new();
        now.each_page(|_, p| {
            *pages.entry(p.source).or_default() += usize::from(p.deleted_at.is_none());
            Ok(())
        })?;
        let brain = self.followed().ok();
        let mut ids: BTreeSet<String> = access.sources.iter().map(|s| s.id.clone()).chain(pages.keys().cloned()).collect();
        ids.extend(brain.iter().flat_map(|b| b.sources()));
        let gone = brain.map(|b| b.gone()).unwrap_or_default();
        ids.extend(gone.keys().cloned());
        let mut all = Vec::new();
        for id in ids {
            let mut said = json!({
                "id": id, "pages": pages.get(&id).unwrap_or(&0), "archived": access.is_archived(&id), "owners": access.owners_of(&id), "readers": access.readers_of(&id),
                "open": self.is_open(&id), "owner_only": self.row(&id).is_some_and(|r| r.owner_only && r.private_to.is_empty()),
            });
            if let Some((brain, place)) = brain.and_then(|b| Some((b, b.place(&id).ok()?))) {
                said["path"] = json!(place.root);
                said["branch"] = place.branch.into();
                said["commit"] = json!(brain.followed(&id)?);
                self.how(brain, &now, &id, &mut said)?;
            } else if let Some((place, why)) = gone.get(&id) {
                said["path"] = json!(place.root);
                said["branch"] = place.branch.clone().into();
                said["trouble"] = why.clone().into();
            }
            all.push(said);
        }
        Ok(all.into())
    }
    fn how(&self, brain: &gbrain_sources::Brain, now: &crate::records::Now, id: &str, said: &mut Value) -> Result<()> {
        let (is, unread) = (brain.now(id)?, now.unread(id)?);
        let first: Vec<_> = unread.iter().take(NAMED_MOST).map(|u| json!({ "path": u.path, "why": u.why, "partly": u.partly })).collect();
        said["pushes"] = is.pushes.into();
        said["not_pushed_because"] = json!(is.push);
        said["trouble"] = json!(is.trouble);
        said["waits_for_a_person"] = json!(is.waits);
        said["held_saves"] = brain.held(id).len().into();
        said["unread"] = json!({ "count": unread.len(), "first": first });
        Ok(())
    }

    /// Takes in what is new in this source's repository, or in all that aren't archived, and returns once a search finds it. `pull`: also what is new in
    /// the remote. A source that has trouble says so and keeps none of the others back.
    pub fn sync(&self, source: Option<&str>, pull: bool) -> Result<Value> {
        let brain = self.followed()?;
        let access = self.records.store().newest().access.clone();
        let names = match source {
            Some(name) => vec![name.to_owned()],
            None => brain.sources().into_iter().chain(brain.gone().into_keys()).filter(|s| !access.is_archived(s)).collect(),
        };
        let mut all = Vec::new();
        for name in names {
            let is_gone = brain.gone().contains_key(&name);
            if !is_gone {
                // One that isn't there is a mistake of whoever asks.
                brain.place(&name)?;
            }
            all.push(match brain.is_there(&name).and_then(|()| brain.sync(&name, pull)) {
                Ok(done) => {
                    let why = done.pulled.as_ref().and_then(|p| p.as_ref().err());
                    json!({ "source": name, "before": done.before, "commit": done.after, "added": done.added, "changed": done.changed, "deleted": done.deleted,
                        "pulled": done.pulled.as_ref().map(std::result::Result::is_ok), "not_pulled_because": why })
                }
                Err(e) => json!({ "source": name, "error": e.to_string() }),
            });
        }
        self.index_changed()?;
        let now = self.records.now()?;
        for said in &mut all {
            let id = said["source"].as_str().unwrap_or_default().to_owned();
            if brain.place(&id).is_ok() {
                self.how(brain, &now, &id, said)?;
            }
        }
        Ok(all.into())
    }
}
