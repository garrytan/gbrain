//! The way back from a copy to the brain it came from: all that isn't as it was copied. For the brain's owner alone.

use crate::brain::Brain;
use crate::copy::{MOVED_BACK, bad, copy_of, keep, tell};
use crate::records::Records;
use gbrain_records::load::{Now, is_copied};
use gbrain_records::rows::{Fact, Page, Version};
use gbrain_records::store::{Error, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::Path;

/// Enough for one answer.
const BYTES_AT_ONCE: usize = 16 << 20;

fn text(bytes: Option<Vec<u8>>, page: &Page) -> Result<Option<String>> {
    bytes.map(String::from_utf8).transpose().map_err(|_| {
        Error::Refused(format!(
            "not_text: the file of {}/{} isn't UTF-8, so the other brain can't take it",
            page.source, page.slug
        ))
    })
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
                    text(files.last(&page.source, &page.path)?, &page)?
                } else {
                    text(files.file(&page.source, &page.path)?.bytes, &page)?
                };
                let versions = now.unchecked().children::<Version>(number)?;
                let new: Vec<_> = versions.into_iter().filter(|v| !is_copied(&v.1.kept)).collect();
                bytes += file.as_ref().map_or(0, String::len) + new.iter().map(|v| v.1.truth.len() + v.1.timeline.len()).sum::<usize>();
                let mut facts = Vec::new();
                for id in now.unchecked().facts_of(number)? {
                    facts.extend(now.unchecked().get::<Fact>(id, 0)?.filter(|f| f.page == number).map(|f| (id, f)));
                }
                json!({ "number": number, "page": page, "private": page.is_private(), "file": file, "versions": new, "facts": facts })
            }
        });
    }
    Ok(
        json!({ "copied_to": copied_to, "numbered_to": now.numbered_to()?, "changed": all, "next": (!is_end).then_some(last) }),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Wish {
    Changed {
        after: u64,
        most: usize,
    },
    /// The other brain has it all now, so nobody may save here any more.
    Done {},
}

/// Answers the other side line by line, and holds the brain meanwhile: nobody else reads it or saves in it. The first answer says which brain it is a
/// copy of, or that it was moved back already.
pub fn back(dir: &Path, lines: impl BufRead, out: &mut impl Write) -> Result<()> {
    let Some(was) = copy_of(dir)? else {
        return Err(Error::Refused(
            "not_a_copy: the brain in this folder isn't a copy of another one".into(),
        ));
    };
    if dir.join(MOVED_BACK).exists() {
        return tell(out, &json!({ "of": was.from, "moved_back": true }));
    }
    let brain = Brain::open(dir)?;
    let access = who_reads(&brain)?;
    tell(
        out,
        &json!({ "of": was.from, "moved_back": false, "access": access }),
    )?;
    for line in lines.lines() {
        match serde_json::from_str::<Wish>(&line?).or_else(|e| bad("a line can't be read", e))? {
            Wish::Changed { after, most } => tell(out, &changed(&brain, after, most)?)?,
            Wish::Done {} => {
                keep(dir, MOVED_BACK, b"{}")?;
                return tell(out, &json!({ "moved_back": true }));
            }
        }
    }
    Ok(())
}
