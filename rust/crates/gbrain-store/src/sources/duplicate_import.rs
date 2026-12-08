//! The duplicate-import check's reads (`listImportOriginDirs`, `sampleImportedDirSlugs`, `sampleDefaultHashTwinSlugs`;
//! SQL in `src/core/engine-sql/sources.ts`, caller `src/core/duplicate-import-check.ts`). Each reads one snapshot.
//!
//! The origin directory of a page is its `source_uri` with the last `/` or `\` segment removed, as
//! `regexp_replace(source_uri, '[/\\][^/\\]+$', '')` computes it: a URI with no separator, or one that ends in a
//! separator, is its own directory. Slugs and directories come back in byte order, as PGLite's C.UTF-8 collation orders.

use std::collections::BTreeSet;

use serde::Serialize;

use crate::Store;
use crate::error::Result;
use crate::link_slug_reads::source_pages;
use crate::pages::{PageRecord, all_pages};
use crate::sources::{all_sources, read_source};

/// The prefix of an importer-recorded origin (`p.source_uri LIKE 'file://%'`).
const FILE_URI_PREFIX: &str = "file://";
/// How many slugs a sample holds (`IMPORT_SAMPLE_LIMIT`).
const SAMPLE_LIMIT: usize = 5;

/// One distinct directory a live page of a live source was imported from: `ImportOriginDirRow`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ImportOriginDirRow {
    pub source_id: String,
    pub dir_uri: String,
    pub local_path: Option<String>,
}

/// One row of a slug sample: the slug and how many slugs matched in all (`SlugSampleRow`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SlugSampleRow {
    pub total: u64,
    pub slug: String,
}

/// `regexp_replace(uri, '[/\\][^/\\]+$', '')`: the text before the last separator, when at least one character follows it.
pub(crate) fn origin_dir(uri: &str) -> &str {
    match uri.rfind(['/', '\\']) {
        Some(at) if at + 1 < uri.len() => &uri[..at],
        _ => uri,
    }
}

fn live_origin(page: &PageRecord) -> Option<&str> {
    if page.deleted_at_us.is_some() {
        return None;
    }
    page.source_uri.as_deref()
}

/// The first `SAMPLE_LIMIT` slugs of `slugs` in byte order, each row carrying how many there were.
fn sample(mut slugs: Vec<String>) -> Vec<SlugSampleRow> {
    slugs.sort();
    let total = slugs.len() as u64;
    slugs
        .into_iter()
        .take(SAMPLE_LIMIT)
        .map(|slug| SlugSampleRow { total, slug })
        .collect()
}

impl Store {
    /// `listImportOriginDirs(excludeSourceId)`: the distinct (source, origin directory) pairs of the live pages whose
    /// `source_uri` starts `file://`, in every source that exists and is not archived except `exclude_source_id`, by
    /// source then directory.
    pub fn list_import_origin_dirs(
        &self,
        exclude_source_id: &str,
    ) -> Result<Vec<ImportOriginDirRow>> {
        let read = self.read()?;
        let live_sources: Vec<_> = all_sources(&*read)?
            .into_iter()
            .filter(|s| !s.archived)
            .collect();
        let mut found: BTreeSet<(String, String)> = BTreeSet::new();
        for page in all_pages(&*read)? {
            let Some(uri) = live_origin(&page).filter(|u| u.starts_with(FILE_URI_PREFIX)) else {
                continue;
            };
            if page.source_id == exclude_source_id
                || !live_sources.iter().any(|s| s.id == page.source_id)
            {
                continue;
            }
            found.insert((page.source_id.clone(), origin_dir(uri).to_owned()));
        }
        Ok(found
            .into_iter()
            .map(|(source_id, dir_uri)| {
                let local_path = live_sources
                    .iter()
                    .find(|s| s.id == source_id)
                    .and_then(|s| s.local_path.clone());
                ImportOriginDirRow {
                    source_id,
                    dir_uri,
                    local_path,
                }
            })
            .collect())
    }

    /// `sampleImportedDirSlugs(sourceId, dirUris)`: the live pages of the source whose origin directory is one of
    /// `dir_uris`: the first five slugs in byte order, each row with the count of all of them. No rows when none match.
    pub fn sample_imported_dir_slugs(
        &self,
        source_id: &str,
        dir_uris: &[String],
    ) -> Result<Vec<SlugSampleRow>> {
        let read = self.read()?;
        let wanted: BTreeSet<&str> = dir_uris.iter().map(String::as_str).collect();
        let slugs = source_pages(&*read, source_id)?
            .into_iter()
            .filter(|p| live_origin(p).is_some_and(|u| wanted.contains(origin_dir(u))))
            .map(|p| p.slug)
            .collect();
        Ok(sample(slugs))
    }

    /// `sampleDefaultHashTwinSlugs(targetSourceId)`: the live pages of the source that a live `default` page with no
    /// origin repeats by slug and non-null content hash, while `default` is not archived and has never synced (no
    /// `last_sync_at`, no `last_commit`): the first five slugs in byte order, each row with the count of all of them.
    pub fn sample_default_hash_twin_slugs(
        &self,
        target_source_id: &str,
    ) -> Result<Vec<SlugSampleRow>> {
        let read = self.read()?;
        let default_unsynced = read_source(&*read, crate::sources::DEFAULT_SOURCE)?
            .is_some_and(|s| !s.archived && s.last_sync_at_us.is_none() && s.last_commit.is_none());
        if !default_unsynced {
            return Ok(Vec::new());
        }
        let twins: std::collections::BTreeMap<String, String> =
            source_pages(&*read, crate::sources::DEFAULT_SOURCE)?
                .into_iter()
                .filter(|p| p.deleted_at_us.is_none() && p.source_uri.is_none())
                .filter_map(|p| p.content_hash.map(|hash| (p.slug, hash)))
                .collect();
        let slugs = source_pages(&*read, target_source_id)?
            .into_iter()
            .filter(|p| p.deleted_at_us.is_none())
            .filter(|p| {
                p.content_hash
                    .as_ref()
                    .is_some_and(|hash| twins.get(&p.slug) == Some(hash))
            })
            .map(|p| p.slug)
            .collect();
        Ok(sample(slugs))
    }
}

#[cfg(test)]
mod tests {
    use super::origin_dir;

    #[test]
    fn the_origin_directory_drops_the_last_slash_or_backslash_segment() {
        assert_eq!(origin_dir("file:///a/b/c.md"), "file:///a/b");
        assert_eq!(origin_dir("file:///C:\\notes\\c.md"), "file:///C:\\notes");
        assert_eq!(origin_dir("file:///a\\b/c.md"), "file:///a\\b");
        assert_eq!(origin_dir("file:///a/b\\c.md"), "file:///a/b");
        assert_eq!(origin_dir("file://c.md"), "file:/");
        assert_eq!(origin_dir("file://"), "file://");
        assert_eq!(origin_dir("file:///a/b/"), "file:///a/b/");
        assert_eq!(origin_dir("file:///a/b\\"), "file:///a/b\\");
        assert_eq!(origin_dir("nodirs"), "nodirs");
        assert_eq!(origin_dir("file:///a/é/ü.md"), "file:///a/é");
        assert_eq!(origin_dir("file:///a/b\nc/d\ne.md"), "file:///a/b\nc");
    }
}
