//! Which folders `gbrain.yml` keeps out of Git: `storage.db_only`, read the way the other engines read it (`src/core/storage-config.ts`). Both are tested
//! with `test/fixtures/gbrain-yml/examples.json`.

use crate::slug::slug;
use crate::text::{space, trim};

pub const NAME: &str = "gbrain.yml";

/// Folders whose pages are saved and never go to Git.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DbOnly {
    /// As they are called on disk in small letters, and as their pages' names begin.
    starts: Vec<String>,
}
impl DbOnly {
    pub fn of(folders: &[String]) -> Self {
        Self { starts: folders.iter().flat_map(|f| starts(f)).collect() }
    }
    /// The folders that a `gbrain.yml` with this text names, or why nobody can tell.
    pub fn read(text: &str) -> Result<Self, String> {
        let raw = Raw::read(text);
        let current = raw.tracked.is_some() || raw.only.is_some();
        let (tracked, only) = if current { (raw.tracked, raw.only) } else { (raw.old_tracked, raw.old_only) };
        let folders = |all: Option<Vec<String>>| -> Vec<String> { all.unwrap_or_default().iter().filter_map(|f| folder(f)).collect() };
        let (tracked, only) = (folders(tracked), folders(only));
        let both = |f: &&String| starts(f).iter().any(|s| tracked.iter().any(|t| starts(t).contains(s)));
        if let Some(f) = only.iter().find(both) {
            return Err(format!("{NAME} names {f} in both db_tracked and db_only"));
        }
        let mut lines = text.split('\n').map(trim).filter(|l| !l.starts_with('#')).filter_map(|l| {
            let l = without_comment(l);
            let rest = l.strip_prefix("db_only").or_else(|| l.strip_prefix("supabase_only"))?;
            rest.trim_start_matches(space).strip_prefix(':').map(trim)
        });
        let unread = |v: &str| !v.is_empty() && list(v).is_none();
        let nothing = |v: &str| v.chars().filter(|c| !space(*c)).collect::<String>() == "[]";
        if lines.clone().any(unread) || only.is_empty() && !lines.all(nothing) {
            return Err(format!("{NAME} has a db_only that can't be read. `gbrain storage status` and docs/storage-tiering.md say how to write it"));
        }
        Ok(Self::of(&only))
    }
    /// Whether the file `path`, or the page made from it, is in one of them.
    pub fn has(&self, path: &str) -> bool {
        !self.starts.is_empty() && {
            let names = [path.to_lowercase(), slug(path)];
            self.starts.iter().any(|s| names.iter().any(|n| n.starts_with(s)))
        }
    }
}

/// `Meeting Notes/` has the page `meeting-notes/card`. A name with a part that no page's name can have, such as `notes/★/`, would cover its parent.
fn starts(folder: &str) -> Vec<String> {
    let name = slug(folder);
    let parts = |s: &str| s.split(['/', '\\']).filter(|p| !p.is_empty()).count();
    let mut all = vec![folder.to_lowercase()];
    all.extend((!name.is_empty() && parts(&name) == parts(folder)).then(|| format!("{name}/")));
    all
}
/// `./drafts/**` as `drafts/`. `None` if it's no folder of the source.
fn folder(name: &str) -> Option<String> {
    let mut parts: Vec<&str> = name.split('/').filter(|p| !matches!(*p, "" | ".")).collect();
    while parts.last().is_some_and(|p| p.chars().all(|c| c == '*')) {
        parts.pop();
    }
    (!parts.is_empty() && !parts.contains(&"..")).then(|| parts.join("/") + "/")
}

type List = Option<Vec<String>>;
#[derive(Default)]
struct Raw {
    tracked: List,
    only: List,
    /// `git_tracked` and `supabase_only`, which count only without the other two.
    old_tracked: List,
    old_only: List,
    keep: List,
}
impl Raw {
    fn list(&mut self, key: &str) -> Option<&mut List> {
        Some(match key {
            "db_tracked" => &mut self.tracked,
            "db_only" => &mut self.only,
            "git_tracked" => &mut self.old_tracked,
            "supabase_only" => &mut self.old_only,
            "keep_db" => &mut self.keep,
            _ => return None,
        })
    }
    fn read(text: &str) -> Self {
        let (mut raw, mut in_storage, mut at) = (Self::default(), false, String::new());
        for line in text.split('\n') {
            let line = without_comment(line.strip_suffix('\r').unwrap_or(line));
            let said = trim(line);
            if said.is_empty() {
                continue;
            }
            let pair = said.split_once(':').map(|(key, value)| (trim(key), trim(value)));
            if !line.starts_with([' ', '\t']) {
                if let Some((key, _)) = pair {
                    in_storage = key == "storage";
                    at.clear();
                }
            } else if !in_storage {
            } else if let Some(item) = said.strip_prefix('-') {
                let value = bare(trim(item));
                if let Some(list) = raw.list(&at).filter(|_| !value.is_empty()) {
                    list.get_or_insert_default().push(value);
                }
            } else if let Some((key, value)) = pair {
                at = key.into();
                if let (Some(to), Some(values)) = (raw.list(key), list(value)) {
                    to.get_or_insert_default().extend(values);
                }
            }
        }
        raw
    }
}

/// How long the value in quotes is that `s` begins with. `''` in single quotes and `\"` in double quotes don't end it.
fn quoted(s: &str) -> Option<usize> {
    let quote = s.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let (mut chars, mut pair) = (s.char_indices().skip(1).peekable(), None);
    while let Some((n, c)) = chars.next() {
        if c == '\\' && quote == '"' {
            chars.next();
        } else if c == quote {
            if quote == '"' || chars.next_if(|next| next.1 == quote).is_none() {
                return Some(n + 1);
            }
            pair = Some(n + 1);
        }
    }
    pair
}
/// A `#` in a value in quotes, as in `"Plans #2/"`, belongs to the value.
fn without_comment(line: &str) -> &str {
    let mut at = 0;
    let mut may_open = true;
    while let Some(c) = line[at..].chars().next() {
        if let Some(n) = quoted(&line[at..]).filter(|_| may_open) {
            at += n;
            may_open = false;
            continue;
        }
        let before = line[..at].chars().next_back();
        if c == '#' && before.is_none_or(space) {
            return line[..at].trim_end_matches(space);
        }
        may_open = matches!(c, '-' | ':' | ',' | '[') || may_open && at > 0 && space(c);
        at += c.len_utf8();
    }
    line
}
/// A value without its quotes.
fn bare(value: &str) -> String {
    let inside = |quote: char| value.strip_prefix(quote)?.strip_suffix(quote);
    if let Some(v) = inside('\'') {
        return v.replace("''", "'");
    }
    let Some(v) = inside('"') else {
        let v = value.strip_prefix(['"', '\'']).unwrap_or(value);
        return v.strip_suffix(['"', '\'']).unwrap_or(v).into();
    };
    let (mut out, mut chars) = (String::new(), v.chars().peekable());
    while let Some(c) = chars.next() {
        let next = chars.next_if(|n| c == '\\' && matches!(n, '"' | '\\'));
        out.push(next.unwrap_or(c));
    }
    out
}
/// A list on one line, such as `[raw/, 'a b/']`. `None` if it's something else, or a value with a space has no quotes: a comma may be missing there.
fn list(text: &str) -> Option<Vec<String>> {
    let mut rest = text.strip_prefix('[')?.strip_suffix(']')?;
    let mut all = Vec::new();
    loop {
        rest = rest.trim_start_matches(space);
        let whole = |n: &usize| matches!(rest[*n..].trim_start_matches(space).chars().next(), None | Some(','));
        let in_quotes = quoted(rest).filter(whole);
        let end = in_quotes.unwrap_or_else(|| rest.find(',').unwrap_or(rest.len()));
        let value = trim(&rest[..end]);
        if in_quotes.is_none() && value.contains(['[', ']']) || !value.starts_with(['"', '\'']) && value.contains(space) {
            return None;
        }
        all.push(bare(value));
        match rest[end..].split_once(',') {
            Some((_, more)) => rest = more,
            None => break,
        }
    }
    all.retain(|v| !v.is_empty());
    Some(all)
}
