//! What gbrain keeps in files of its own beside the store, when a brain is made again in the place of one that is there. The backup has them as they were
//! then. What gbrain knows of the chats, and what the owner chose for them and for Google, is as in the brain that is there.

use crate::brain::{Brain, SOURCES, listed};
use gbrain_records::access::Caller;
use gbrain_records::disk::{open_private, sync_dir};
use gbrain_records::store::Result;
use gbrain_save::commands::Key;
use gbrain_sources::Place;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;

/// `src/core/rust-next/chat-records.ts`: a file for each chat.
const RECORDS: &str = "chats.redacted";
/// `src/cli/rust-next/archive.ts`: every page that was ever made of a chat, and the settings.
const NAMES: &str = "chats.names";
const CHATS: &str = "chats.json";
/// `src/core/rust-next/google-settings.ts`: a file for each source.
pub const GOOGLE: &str = "google";
/// `src/core/rust-next/collector-settings.ts`: for each source what was chosen (`.json`), how far it was read (`.state`) and which page is which item's (`.items`).
pub const COLLECTORS: &str = "collectors";

/// `there`: the folder of the brain that is there, and `old` that brain if it can be read. `is_same`: the backup is of this brain, as far as that can be told.
/// `at`: the new one's folder, with everything that the backup has.
pub fn go_on(there: &Path, old: Option<&Brain>, is_same: bool, at: &Path) -> Result<()> {
    // Another brain has other readers, also of sources with the same names.
    if !is_same {
        return Ok(());
    }
    for name in json_files(&there.join(RECORDS))? {
        if let Some(text) = read(&there.join(RECORDS).join(&name))? {
            write(&at.join(RECORDS), &name, &text)?;
        }
    }
    // How far each has read stays as in the backup, so what is missing since is read again.
    choose(there, at, CHATS, &["off", "source", "timezone"])?;
    let sources: Vec<Place> = read(&at.join(SOURCES))?.map_or(Ok(Vec::new()), |text| listed(SOURCES, &text))?;
    for name in json_files(&there.join(GOOGLE))? {
        let name = name.to_string_lossy();
        if sources.iter().any(|s| format!("{}.json", s.source) == name) {
            choose(&there.join(GOOGLE), &at.join(GOOGLE), &name, &["config", "redact_credentials"])?;
        }
    }
    for name in json_files(&there.join(COLLECTORS))? {
        let (at, there) = (at.join(COLLECTORS), there.join(COLLECTORS));
        // A source that the backup lacks would be made anew by these.
        if sources.iter().any(|s| format!("{}.json", s.source) == name.to_string_lossy()) {
            if let Some(text) = read(&there.join(&name))? {
                write(&at, &name, &text)?;
            }
            let items: OsString = Path::new(&name).with_extension("items").into();
            if let Some(now) = read(&there.join(&items))? {
                write(&at, &items, &both(&read(&at.join(&items))?.unwrap_or_default(), &now))?;
            }
        }
    }
    if let (Some(old), Some(now)) = (old, read(&there.join(NAMES))?) {
        let mut all = read(&at.join(NAMES))?.unwrap_or_default();
        let known: BTreeSet<_> = String::from_utf8_lossy(&all).lines().map(str::to_owned).collect();
        for line in String::from_utf8_lossy(&now).lines().filter(|l| !known.contains(*l)) {
            // One that is still there is saved again if the backup lacks it.
            if let Some((source, slug)) = line.split_once(' ')
                && was_deleted(old, source, slug)?
            {
                all.extend_from_slice(line.as_bytes());
                all.push(b'\n');
            }
        }
        write(at, NAMES.as_ref(), &all)?;
    }
    Ok(())
}
/// The items of both files, each as it is now. A page that no repository has says again what it said then, so the texts of then stay known as the
/// collector's own. The last one of each is at the end: the first to go are the others.
fn both(then: &[u8], now: &[u8]) -> Vec<u8> {
    let items = |text: &[u8]| -> BTreeMap<String, Value> {
        let all = String::from_utf8_lossy(text).lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect::<Vec<_>>();
        all.into_iter().filter_map(|i| Some((i["item"].as_str()?.to_owned(), i))).collect()
    };
    let made = |item: &Value| item["made"].as_array().cloned().unwrap_or_default();
    let mut all = items(then);
    for (name, mut item) in items(now) {
        if let Some(was) = all.get(&name) {
            let (mut old, mut new) = (made(was), made(&item));
            let last = [old.pop(), new.pop()];
            old.extend(new.into_iter().chain(last.into_iter().flatten()));
            let known = old.iter().enumerate().filter(|(i, one)| !old[i + 1..].contains(one)).map(|(_, one)| one.clone());
            item["made"] = known.collect();
        }
        all.insert(name, item);
    }
    all.values().flat_map(|item| format!("{item}\n").into_bytes()).collect()
}
/// Whether the page isn't there any more, or another one of the same day. If that can't be told, it counts as there: a chat that comes back can be deleted
/// again, and one that is never saved again is lost.
fn was_deleted(old: &Brain, source: &str, slug: &str) -> Result<bool> {
    let page = |slug: &str| -> Result<Option<Value>> {
        let said = old.command(Caller::local(), Key::default(), "get_page", &json!({ "slug": slug, "source_id": source, "include_content": true }))?;
        Ok((said["refused"]["code"] != "page_not_found").then_some(said))
    };
    let Some(first) = page(slug)? else { return Ok(true) };
    let slug = slug.rsplit_once("-p").filter(|s| s.1.parse::<u32>().is_ok()).map_or(slug, |s| s.0);
    let about = first["answer"]["content"].as_str().unwrap_or_default().strip_prefix("---\n").and_then(|t| t.split_once("\n---")).map_or("", |t| t.0);
    let parts = about.lines().find_map(|l| l.trim().strip_prefix("parts:")?.trim().parse::<u32>().ok()).unwrap_or(1);
    for part in 2..=parts {
        if page(&format!("{slug}-p{part}"))?.is_none() {
            return Ok(true);
        }
    }
    Ok(false)
}
/// Of the file `name`, `keys` are as in the brain that is there.
fn choose(there: &Path, at: &Path, name: &str, keys: &[&str]) -> Result<()> {
    let Some(now) = read(&there.join(name))? else { return Ok(()) };
    let was = read(&at.join(name))?.unwrap_or_else(|| b"{}".to_vec());
    // One that can't be read says nothing of what was chosen. It stays so: gbrain names it, and does nothing until somebody has looked at it.
    let Ok(now) = serde_json::from_slice::<Map<String, Value>>(&now) else { return write(at, name.as_ref(), &now) };
    let mut new = serde_json::from_slice::<Map<String, Value>>(&was).unwrap_or_default();
    for key in keys {
        match now.get(*key) {
            Some(value) => new.insert((*key).into(), value.clone()),
            None => new.remove(*key),
        };
    }
    write(at, name.as_ref(), &serde_json::to_vec_pretty(&new)?)
}
fn json_files(at: &Path) -> Result<Vec<OsString>> {
    match std::fs::read_dir(at) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        all => Ok(all?.map(|f| f.map(|f| f.file_name())).filter(|n| n.as_ref().is_err() || n.as_ref().is_ok_and(|n| n.to_string_lossy().ends_with(".json"))).collect::<std::io::Result<_>>()?),
    }
}
fn read(file: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::read(file) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        text => Ok(Some(text?)),
    }
}
fn write(folder: &Path, name: &std::ffi::OsStr, text: &[u8]) -> Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
    let mut file = open_private(&folder.join(name))?;
    file.set_len(0)?;
    file.write_all(text)?;
    file.sync_all()?;
    Ok(sync_dir(folder)?)
}
