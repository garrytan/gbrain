//! The way back from a copy to the brain it came from: all that isn't as it was copied. For the brain's owner alone.

use crate::brain::Brain;
use crate::records::Records;
use gbrain_records::load::{Now, is_copied};
use gbrain_records::rows::{Page, Version};
use gbrain_records::store::{Error, Result};
use serde_json::{Value, json};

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
                json!({ "number": number, "page": page, "private": page.is_private(), "file": file, "versions": new })
            }
        });
    }
    Ok(
        json!({ "copied_to": copied_to, "numbered_to": now.numbered_to()?, "changed": all, "next": (!is_end).then_some(last) }),
    )
}
