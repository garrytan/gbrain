//! The recorded-origin census reads (the TypeScript `engine-sql/file-claims.ts`): which other live pages of a source
//! name a file by its file name, so `persistence/file-claims.ts findLiveFileClaimants` can let realpath decide each.
//!
//! Members: readSourceMaxPageId, listFileClaimCandidates.
//!
//! The SQL matches by name with the expression indexes of migration v219. The store has no name index, so both reads
//! scan the source's page records (`link_slug_reads::source_pages`, id order) and apply the same predicates:
//!  - a recorded path matches when the name after its last `/`, once `\` is read as `/` and edge spaces are trimmed
//!    (`btrim`), is the file name after its last `\`; on POSIX the slash-only name of the trimmed path must also be
//!    the whole file name (a `\` is an ordinary file-name character there); on Windows the first check is the whole
//!    check;
//!  - a recorded URI matches when it starts with `file:` and the text after its last `/` is one of the URI names.
//!
//! Keys: this family adds none. It reads the page records under `keys::PAGE`.

use serde::{Deserialize, Serialize};

use crate::link_slug_reads::source_pages;
use crate::{Result, Store};

/// The page size of the census (the SQL's `LIMIT 100`).
const CANDIDATE_PAGE: usize = 100;

/// `listFileClaimCandidates`'s window: the source, the page asking (never a candidate), the id window
/// (`after_id < id <= max_id`), the target's file name, the names a `file:` URI may end with, and whether the
/// host reads paths the Windows way.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct FileClaimCandidatesRead {
    pub source_id: String,
    pub page_id: i64,
    pub after_id: i64,
    pub max_id: i64,
    pub file_name: String,
    pub uri_names: Vec<String>,
    pub win32: bool,
}

/// One candidate: a live page of the source that names the file by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileClaimCandidateRow {
    pub id: u64,
    pub slug: String,
    pub source_path: Option<String>,
    pub source_uri: Option<String>,
}

/// The text after the last `/` (the whole text when it has none), as `regexp_replace(x, '^.*/', '')`.
fn after_last_slash(text: &str) -> &str {
    text.rsplit('/').next().unwrap_or(text)
}

/// `btrim(text)`: edge spaces removed (only U+0020, as Postgres' default).
fn btrim(text: &str) -> &str {
    text.trim_matches(' ')
}

fn path_matches(path: &str, read: &FileClaimCandidatesRead) -> bool {
    let trimmed = btrim(path);
    let indexed = trimmed.replace('\\', "/");
    let indexed = after_last_slash(&indexed);
    if read.win32 {
        return indexed == read.file_name;
    }
    let name = read
        .file_name
        .rsplit('\\')
        .next()
        .unwrap_or(&read.file_name);
    indexed == name && after_last_slash(trimmed) == read.file_name
}

fn uri_matches(uri: &str, read: &FileClaimCandidatesRead) -> bool {
    uri.starts_with("file:")
        && read
            .uri_names
            .iter()
            .any(|name| name == after_last_slash(uri))
}

impl Store {
    /// `readSourceMaxPageId(sourceId)`: the highest page id the source has ever kept (soft-deleted pages
    /// included), or 0 for a source with no page.
    pub fn read_source_max_page_id(&self, source_id: &str) -> Result<u64> {
        let read = self.read()?;
        Ok(source_pages(&*read, source_id)?
            .last()
            .map_or(0, |page| page.id))
    }

    /// `listFileClaimCandidates(read)`: up to 100 live pages of the source in the id window, other than the
    /// asking page, whose recorded path or `file:` URI names the file by name, in id order.
    pub fn list_file_claim_candidates(
        &self,
        read: &FileClaimCandidatesRead,
    ) -> Result<Vec<FileClaimCandidateRow>> {
        let kv = self.read()?;
        let in_window = |id: u64| {
            i64::try_from(id)
                .is_ok_and(|id| id != read.page_id && id > read.after_id && id <= read.max_id)
        };
        Ok(source_pages(&*kv, &read.source_id)?
            .into_iter()
            .filter(|page| page.deleted_at_us.is_none() && in_window(page.id))
            .filter(|page| {
                page.source_path
                    .as_deref()
                    .is_some_and(|path| path_matches(path, read))
                    || page
                        .source_uri
                        .as_deref()
                        .is_some_and(|uri| uri_matches(uri, read))
            })
            .take(CANDIDATE_PAGE)
            .map(|page| FileClaimCandidateRow {
                id: page.id,
                slug: page.slug,
                source_path: page.source_path,
                source_uri: page.source_uri,
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(file_name: &str, win32: bool) -> FileClaimCandidatesRead {
        FileClaimCandidatesRead {
            file_name: file_name.into(),
            uri_names: vec![file_name.into()],
            win32,
            ..Default::default()
        }
    }

    #[test]
    fn a_path_matches_by_its_trimmed_name_after_the_last_slash() {
        let posix = read("target.md", false);
        assert!(path_matches("other/target.md", &posix));
        assert!(path_matches(" spaced/target.md ", &posix));
        assert!(!path_matches("notes/other.md", &posix));
        assert!(!path_matches("notes/xtarget.md", &posix));
    }

    #[test]
    fn a_backslash_separates_only_on_windows() {
        assert!(!path_matches("win\\target.md", &read("target.md", false)));
        assert!(path_matches("win\\target.md", &read("target.md", true)));
        // On POSIX a name that holds a backslash is the whole file name.
        assert!(path_matches(
            "dir/win\\target.md",
            &read("win\\target.md", false)
        ));
    }

    #[test]
    fn a_uri_matches_only_with_the_file_scheme() {
        let posix = read("target.md", false);
        assert!(uri_matches("file:///srv/a/target.md", &posix));
        assert!(!uri_matches("https://example.com/target.md", &posix));
        assert!(!uri_matches("file:///srv/a/other.md", &posix));
    }
}
