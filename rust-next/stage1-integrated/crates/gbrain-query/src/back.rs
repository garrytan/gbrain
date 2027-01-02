//! The way back from a copy to the brain it came from: all that isn't as it was copied. For the brain's owner alone.

use crate::brain::Brain;
use crate::copy::{MOVED_BACK, bad, copy_of, has_moved_back, keep, says, tell};
use crate::records::Records;
use gbrain_records::load::{Now, is_copied};
use gbrain_records::rows::{Body, Fact, Page, Version};
use gbrain_records::store::{Called, Error, Reader, Result, Store, Tables};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Write};
use std::path::Path;
use std::time::{Duration, Instant};

/// A program of release 0.60.897.0 looks whether its brain was left, and only then waits for it, for 0.2 seconds. Whoever leaves a brain keeps it longer than that.
const LAST_LOOK: Duration = Duration::from_secs(2);
/// In the file that says so, until it's certain that no such program gets the brain any more.
const LEAVING: &str = "leaving";
/// Enough for one answer.
const BYTES_AT_ONCE: usize = 16 << 20;

/// The text of a file as the other brain reads it from Git too, with a sign for each letter that isn't UTF-8, and whether it has one of those.
fn text(bytes: Vec<u8>) -> (String, bool) {
    String::from_utf8(bytes).map_or_else(|e| (String::from_utf8_lossy(e.as_bytes()).into_owned(), true), |text| (text, false))
}

/// Who may read what, as `copy` got it, without the rows it came from.
fn who_reads(brain: &Brain) -> Result<Value> {
    let mut all = brain
        .records
        .store()
        .snapshot()?
        .unchecked()
        .read_access()?;
    for kept in (all.sources.iter_mut().map(|s| &mut s.kept))
        .chain(all.members.values_mut().map(|m| &mut m.kept))
    {
        *kept = Value::Null;
    }
    Ok(json!({
        "sources": all.sources,
        "members": all.members.into_values().collect::<Vec<_>>(),
        "owner": all.settings.owner,
    }))
}

/// Pages and facts after this number, in their order. `next` is where to go on, and null at the end.
pub fn changed(brain: &Brain, after: u64, most: usize) -> Result<Value> {
    let now = brain.records.store().snapshot()?;
    let (Records::Followed(files), Some(copied_to)) = (&brain.records, now.copied_to()?) else {
        return Err(Error::Refused(
            "not_a_copy: this brain isn't a copy that noted what changed in it, so nobody can say what to bring back".into(),
        ));
    };
    let (mut all, mut bytes, mut last) = (Vec::new(), 0, after);
    let most = most.clamp(1, 1000);
    let some = now.touched_after(after, most)?;
    let mut is_end = some.len() < most;
    for (number, what) in some {
        if bytes > BYTES_AT_ONCE {
            is_end = false;
            break;
        }
        last = number;
        all.push(match what {
            Now::Gone => json!({ "number": number, "gone": true }),
            Now::Fact(fact) => json!({ "number": number, "fact": fact }),
            Now::Page(page) => {
                let file = if page.path.is_empty() {
                    None
                } else if page.deleted_at.is_some() {
                    files.last(&page.source, &page.path)?
                } else {
                    files.file(&page.source, &page.path)?.bytes
                };
                let (file, garbled) = file.map(text).unzip();
                let versions = now.unchecked().children::<Version>(number)?;
                let is_open = |v: &Version| {
                    let whole = (v.truth.clone(), v.timeline.clone());
                    !v.is_private() && v.open.as_ref().is_none_or(|o| *o == whole)
                };
                let open: Vec<u64> = (versions.iter()).filter(|v| is_open(&v.1)).map(|v| v.0).collect();
                let new: Vec<_> = versions.into_iter().filter(|v| !is_copied(&v.1.kept)).collect();
                bytes += file.as_ref().map_or(0, String::len) + new.iter().map(|v| v.1.truth.len() + v.1.timeline.len()).sum::<usize>();
                let current = is_current(now.unchecked(), number, &page)?;
                // The file of that name is another page's by now.
                let said = if current { None } else { now.unchecked().get::<Body>(number, 0)? };
                bytes += said.as_ref().map_or(0, |b| b.truth.len() + b.timeline.len());
                let mut facts = Vec::new();
                for id in now.unchecked().facts_of(number)? {
                    facts.extend(now.unchecked().get::<Fact>(id, 0)?.filter(|f| f.page == number).map(|f| (id, f)));
                }
                json!({ "number": number, "page": page, "current": current, "private": page.is_private(), "file": file.filter(|_| current), "garbled": garbled == Some(true), "said": said.map(|b| (b.truth, b.timeline)), "versions": new, "open_versions": open, "facts": facts })
            }
        });
    }
    Ok(
        json!({ "copied_to": copied_to, "numbered_to": now.numbered_to()?, "changed": all, "next": (!is_end).then_some(last) }),
    )
}

/// Whether its name means this page: the live one, or else the one that had it last.
fn is_current<T: Tables>(r: &Reader<T>, number: u64, page: &Page) -> Result<bool> {
    if page.deleted_at.is_none() {
        return Ok(true);
    }
    for (other, how) in r.called(&page.source, &page.slug)? {
        if how == Called::Now {
            return Ok(false);
        }
        if how == Called::Deleted
            && let Some(p) = r.get::<Page>(other, 0)?
            && (p.updated_lsn, other) > (page.updated_lsn, number)
        {
            return Ok(false);
        }
    }
    Ok(true)
}
/// What each name means, after this number, whether it changed or not: the page's number, source, name, and whether it's deleted, whether only its
/// owner reads it, and what it says itself about that. A page that is closed only for what it was made from has no mark, and none may be made of it: the last
/// are the numbers of everything it was made from and its own, which no other page has.
fn pages(brain: &Brain, after: u64, most: usize) -> Result<Value> {
    let now = brain.records.store().snapshot()?;
    let r = now.unchecked();
    let (mut all, mut last, mut seen) = (Vec::new(), after, 0);
    r.scan((after + 1, 0), None, |number, _, p: Page| {
        (last, seen) = (number, seen + 1);
        if is_current(r, number, &p)? {
            let is_deleted = p.deleted_at.is_some();
            let from = r.is_closed_with_another(number)?.then(|| r.lineage(number)).transpose()?;
            let mut one = vec![
                json!(number),
                json!(p.source),
                json!(p.slug),
                json!(is_deleted),
                json!(p.is_private() || from.is_some()),
                p.frontmatter["visibility"].clone(),
            ];
            one.extend(from.map(|f| json!(f)));
            all.push(one);
        }
        Ok(seen < most)
    })?;
    Ok(json!({ "pages": all, "next": (seen >= most).then_some(last) }))
}
/// What saves say that nobody reads, because Git has another text of the same file. Whoever made them hasn't settled that.
fn held(brain: &Brain) -> Result<Value> {
    let Records::Followed(files) = &brain.records else {
        return Ok(json!({ "held": [] }));
    };
    let mut all = Vec::new();
    for source in files.sources() {
        let mut waits = files.held(&source);
        for id in waits.iter().map(|k| k.id.clone()).collect::<Vec<_>>() {
            // The half that stays here was taken back with it.
            if files.known(&format!("{id}:back"))?.is_some() {
                waits.extend(files.known(&format!("{id}:private"))?);
            }
        }
        for file in waits.into_iter().filter_map(|k| k.save).flat_map(|s| s.files) {
            all.push(json!({ "source": source, "path": file.path, "text": file.bytes }));
        }
    }
    Ok(json!({ "held": all }))
}
/// The files of every source that saves wait to commit, `held`: also those that wait for somebody's word.
fn waiting(files: &gbrain_sources::Brain, held: bool) -> BTreeMap<String, BTreeSet<String>> {
    let mut waiting: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    files.engine().look(|all| {
        for w in all.values().filter(|w| held || w.held.is_none()) {
            // What a folder keeps out of Git doesn't wait for it.
            let stays = |path: &String| w.saving.private.contains(path) || !held && w.saving.beside.contains(path);
            let open = (w.saving.save.files.iter()).filter(|f| !stays(&f.path));
            let its = waiting.entry(w.saving.source.clone()).or_default();
            its.extend(open.map(|f| f.path.clone()));
        }
    });
    waiting
}
/// What was forgotten here, each with a print of the words and never the words, after the first `from` of them.
/// The commit that every source was read up to, and the files up to there that aren't read, with why.
fn in_git(brain: &Brain) -> Result<Value> {
    let Records::Followed(files) = &brain.records else {
        return Ok(json!({}));
    };
    let (read, mut all) = (brain.records.now()?, serde_json::Map::new());
    // Before the commits, so that a save which goes to Git in between is in one of the two.
    let mut waiting = waiting(files, true);
    for source in files.sources() {
        let Some(commit) = files.followed(&source)? else {
            continue;
        };
        let waiting = waiting.remove(&source).unwrap_or_default();
        let unread = read.unread(&source)?;
        let unread: Vec<_> = unread.into_iter().map(|u| json!([u.path, u.why])).collect();
        all.insert(source, json!({ "commit": commit, "unread": unread, "waiting": waiting }));
    }
    Ok(all.into())
}

fn withdrawals(brain: &Brain, from: usize, most: usize) -> Result<Value> {
    let now = brain.records.store().snapshot()?;
    let mut all = now.unchecked().all_withdrawals()?;
    let next = from + most.clamp(1, 10_000);
    let is_end = next >= all.len();
    let some = all.drain(from.min(all.len())..next.min(all.len()));
    let some = some.map(|w| json!({ "source": w.source, "visibility": w.visibility, "subject": w.subject, "fact_hash": w.fingerprint, "withdrawn_on": w.withdrawn_on }));
    Ok(json!({ "withdrawals": some.collect::<Vec<_>>(), "next": (!is_end).then_some(next) }))
}
/// Whether each of these claims was forgotten, so that nobody can say it again here.
fn are_forgotten(brain: &Brain, claims: &[Claim]) -> Result<Value> {
    let now = brain.records.store().snapshot()?;
    let is = |c: &Claim| {
        let r = now.unchecked();
        r.would_be_withdrawn(&c.source, &c.subject, &c.visibility, &c.text)
    };
    Ok(json!({ "are_forgotten": claims.iter().map(is).collect::<Result<Vec<_>>>()? }))
}
/// Every private fact after this number.
fn private_facts(brain: &Brain, after: u64, most: usize) -> Result<Value> {
    let now = brain.records.store().snapshot()?;
    let (mut all, mut last, mut seen) = (Vec::new(), after, 0);
    now.unchecked()
        .scan((after + 1, 0), None, |number, _, f: Fact| {
            (last, seen) = (number, seen + 1);
            if f.is_private() {
                all.push(number);
            }
            Ok(seen < most)
        })?;
    Ok(json!({ "private_facts": all, "next": (seen >= most).then_some(last) }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    source: String,
    subject: String,
    visibility: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Wish {
    Changed {
        after: u64,
        most: usize,
    },
    /// What the other brain is held against at the end, whatever was brought back before.
    Pages {
        after: u64,
        most: usize,
    },
    PrivateFacts {
        after: u64,
        most: usize,
    },
    Withdrawals {
        after: usize,
        most: usize,
    },
    AreForgotten {
        claims: Vec<Claim>,
    },
    Held {},
    /// Which saves were asked for here, so that none of them is carried out again there.
    Requests {},
    /// Whether each of these was purged here or before.
    Purged {
        source: String,
        hashes: Vec<String>,
    },
    /// The other brain has it all now, so nobody may save here any more. Unless a save waits where somebody committed meanwhile: what becomes of it is open until that is
    /// read, and the other brain has to ask for all of it again. So it does when Git was busy before, and such a save went there only now and says something else since.
    /// The `last` time it stays as it is, and so it does for a GBrain from before this, which doesn't say which time it is and wouldn't ask again.
    Done {
        last: Option<bool>,
    },
}

/// Whoever leaves a brain keeps it until that is certain. If nobody has it although it isn't, that one was killed, and an older program may have saved here since.
fn was_it_left(dir: &Path) -> Result<()> {
    let until = Instant::now() + 2 * LAST_LOOK;
    while says(dir, LEAVING) {
        match Store::hold(dir) {
            Ok(_held) if says(dir, LEAVING) => std::fs::remove_file(dir.join(MOVED_BACK))?,
            Err(why) if Instant::now() > until => return Err(why),
            _ => {}
        }
    }
    Ok(())
}

/// Answers the other side line by line, and holds the brain meanwhile: nobody else reads it or saves in it. The first answer says which brain it is a
/// copy of, or that it was moved back already.
pub fn back(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    let Some(was) = copy_of(dir)? else {
        return Err(Error::Refused(
            "not_a_copy: the brain in this folder isn't a copy of another one".into(),
        ));
    };
    // Someone may commit meanwhile. The other brain reads that from Git afterwards, so nothing here may change between two answers.
    let brain = loop {
        was_it_left(dir)?;
        match Brain::open_still(dir) {
            // Another one of these had it until now, and may be at its end.
            Err(_) if says(dir, LEAVING) => {}
            Err(_) if has_moved_back(dir) => return tell(out, &json!({ "of": was.from, "moved_back": true })),
            brain => break brain?,
        }
    };
    if let Records::Followed(files) = &brain.records {
        // What a save waits for shows now, and not between two answers.
        for source in files.sources() {
            while files.round(&source).is_ok_and(|went| went) {}
        }
    }
    let access = who_reads(&brain)?;
    let git = in_git(&brain)?;
    tell(
        out,
        &json!({ "of": was.from, "moved_back": false, "access": access, "git": git, "can_ask_again": true }),
    )?;
    for line in lines.lines() {
        match serde_json::from_str::<Wish>(&line?).or_else(|e| bad("a line can't be read", e))? {
            Wish::Changed { after, most } => tell(out, &changed(&brain, after, most)?)?,
            Wish::Pages { after, most } => tell(out, &pages(&brain, after, most)?)?,
            Wish::PrivateFacts { after, most } => tell(out, &private_facts(&brain, after, most)?)?,
            Wish::Withdrawals { after, most } => tell(out, &withdrawals(&brain, after, most)?)?,
            Wish::AreForgotten { claims } => tell(out, &are_forgotten(&brain, &claims)?)?,
            Wish::Purged { source, hashes } => tell(out, &json!({ "purged": brain.were_purged(&source, &hashes)? }))?,
            Wish::Held {} => tell(out, &held(&brain)?)?,
            Wish::Requests {} => {
                let now = brain.records.store().snapshot()?;
                let (salt, requests) = now.unchecked().requests()?;
                tell(out, &json!({ "salt": salt, "requests": requests }))?;
            }
            Wish::Done { last } => {
                let mut left = BTreeMap::new();
                if let Records::Followed(files) = &brain.records {
                    left = waiting(files, false);
                    left.retain(|_, files| !files.is_empty());
                    let behind = |source: &str| files.is_behind(source).unwrap_or(true);
                    if last == Some(false) && left.keys().any(|source| behind(source)) {
                        return tell(out, &json!({ "again": true }));
                    }
                    // Git can have been busy at the start, and nobody commits for this brain later.
                    let texts = || {
                        let all = left.iter().flat_map(|(source, paths)| paths.iter().map(move |path| (source, path)));
                        all.map(|(source, path)| Ok(files.file(source, path)?.bytes)).collect::<Result<Vec<_>>>()
                    };
                    let before = texts()?;
                    for source in left.keys().filter(|source| !behind(source)) {
                        while files.round(source).is_ok_and(|went| went) {}
                    }
                    if last == Some(false) && texts()? != before {
                        return tell(out, &json!({ "again": true }));
                    }
                    left = waiting(files, false);
                    left.retain(|_, files| !files.is_empty());
                }
                keep(dir, MOVED_BACK, json!({ LEAVING: true }).to_string().as_bytes())?;
                std::thread::sleep(LAST_LOOK);
                keep(dir, MOVED_BACK, b"{}")?;
                return tell(out, &if left.is_empty() { json!({ "moved_back": true }) } else { json!({ "moved_back": true, "waiting": left }) });
            }
        }
    }
    Ok(())
}

/// Gives this brain up, and returns once nobody has it open and nobody will. `stop` asks whoever answers to stop.
pub fn leave(dir: &Path, mut stop: impl FnMut() -> Result<()>) -> Result<()> {
    let held = loop {
        // Until one that was still opening the brain answers, and can be stopped too.
        stop()?;
        match Store::hold(dir) {
            Err(Error::Refused(_)) => {}
            held => break held?,
        }
    };
    // Everything may be back in the other brain already.
    if !dir.join(MOVED_BACK).exists() || says(dir, LEAVING) {
        keep(dir, MOVED_BACK, json!({ "given_up": true, "unfinished": true }).to_string().as_bytes())?;
    }
    std::thread::sleep(LAST_LOOK);
    drop(held);
    Ok(())
}
