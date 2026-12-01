//! The entity resolver's page reads (`src/core/entities/resolve.ts`) that ran through `executeRaw`,
//! as `src/core/engine-sql/entity-reads.ts` sends them. Frontmatter values are read as PostgreSQL's
//! `->>` reads them (`cli_reads::reads::retired`).

use crate::Store;
use crate::chunks::read_chunks;
use crate::cli_reads::pg_text::pg_lower;
use crate::cli_reads::reads::retired;
use crate::error::{Result, StoreError};
use crate::facts::{OwnerOnlyCache, PrivacyPolicy, page_hidden};
use crate::keyword::{TRGM_SIMILARITY_THRESHOLD, real_to_js, sql_ilike, sql_like, trgm_similarity};
use crate::link_queries::ranks;
use crate::links::{in_links, out_links};
use crate::pages::{pages_of_source, read_page, read_page_by_id};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// One `readLivePageTypes` row: a live page's slug and type.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LivePageTypeRow {
    pub slug: String,
    #[serde(rename = "type")]
    pub page_type: String,
}

/// One `readTrigramCandidates` row; `score` only on the `fuzzy` arm, as only its SQL selects one.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TrigramCandidateRow {
    pub slug: String,
    pub title: String,
    #[serde(rename = "type")]
    pub page_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}

/// One `readPrefixTitleMatches` row.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PrefixTitleRow {
    pub slug: String,
    pub title: String,
}

/// One `readPrefixCandidates` row.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PrefixCandidateRow {
    pub slug: String,
    pub connection_count: i64,
}

impl Store {
    /// `readLiveSlugs(sourceId, slugs, { limit? })`: the slugs among `slugs` at which a live page
    /// sits in the source, retired or not, each once (`slug = ANY(...)` is a filter), in list order;
    /// `limit` stops the read at that many.
    pub fn read_live_slugs(
        &self,
        source_id: &str,
        slugs: &[String],
        limit: Option<usize>,
    ) -> Result<Vec<String>> {
        let read = self.read()?;
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for slug in slugs {
            if limit.is_some_and(|n| out.len() >= n) {
                break;
            }
            if !seen.insert(slug.as_str()) {
                continue;
            }
            if let Some(page) =
                read_page(&*read, source_id, slug)?.filter(|p| p.deleted_at_us.is_none())
            {
                out.push(page.slug);
            }
        }
        Ok(out)
    }

    /// `readLivePageTypes(sourceId, slugs, policy)`: the live pages of the source among `slugs`,
    /// retired or not, with their types, that the page policy (when given) does not hide, each
    /// once, in list order (the SQL sets none).
    pub fn read_live_page_types(
        &self,
        source_id: &str,
        slugs: &[String],
        policy: Option<&PrivacyPolicy>,
    ) -> Result<Vec<LivePageTypeRow>> {
        let read = self.read()?;
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for slug in slugs {
            if !seen.insert(slug.as_str()) {
                continue;
            }
            let Some(page) =
                read_page(&*read, source_id, slug)?.filter(|p| p.deleted_at_us.is_none())
            else {
                continue;
            };
            if let Some(policy) = policy
                && page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            out.push(LivePageTypeRow {
                slug: page.slug,
                page_type: page.page_type,
            });
        }
        Ok(out)
    }

    /// `readTrigramCandidates(sourceId, { arm, titleLc, slugFragment, privacy })`: the live,
    /// non-retired pages of the source whose lowered title is trigram-similar to `title_lc`
    /// (`lower(title) % $2`, the f32 similarity widened against the f64 threshold) or whose slug
    /// contains `slug_fragment` (`slug ILIKE '%' || $3 || '%'`, wildcards kept), that the page
    /// policy (when given) does not hide; best `GREATEST` of the two real similarities first, ties
    /// by slug bytes; five rows (`same_name`, `fuzzy`) or twenty (`near`). Only `fuzzy` returns
    /// the score.
    pub fn read_trigram_candidates(
        &self,
        source_id: &str,
        arm: &str,
        title_lc: &str,
        slug_fragment: &str,
        policy: Option<&PrivacyPolicy>,
    ) -> Result<Vec<TrigramCandidateRow>> {
        let limit = match arm {
            "same_name" | "fuzzy" => 5,
            "near" => 20,
            other => {
                return Err(StoreError::invalid(format!(
                    "readTrigramCandidates: unknown arm {other}"
                )));
            }
        };
        let read = self.read()?;
        let pattern = format!("%{slug_fragment}%");
        let mut rows: Vec<(f32, TrigramCandidateRow)> = Vec::new();
        for page in pages_of_source(&*read, source_id)? {
            if page.source_id != source_id
                || page.deleted_at_us.is_some()
                || retired(&page.frontmatter)
            {
                continue;
            }
            let title_sim = trgm_similarity(&pg_lower(&page.title), title_lc);
            if f64::from(title_sim) < TRGM_SIMILARITY_THRESHOLD && !sql_ilike(&page.slug, &pattern)
            {
                continue;
            }
            if let Some(policy) = policy
                && page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            let score = title_sim.max(trgm_similarity(&page.slug, slug_fragment));
            rows.push((
                score,
                TrigramCandidateRow {
                    score: (arm == "fuzzy").then(|| real_to_js(score)),
                    slug: page.slug,
                    title: page.title,
                    page_type: page.page_type,
                },
            ));
        }
        rows.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| a.1.slug.as_bytes().cmp(b.1.slug.as_bytes()))
        });
        Ok(rows.into_iter().take(limit).map(|(_, row)| row).collect())
    }

    /// `readPrefixCandidates(sourceId, { patterns } | { pattern }, policy, countSources)`: the live,
    /// non-retired pages of the source whose slug matches any of the LIKE `patterns` and that the
    /// page policy (when given) does not hide, with their connection count (inbound plus outbound
    /// ranking links, `rankingLinkSql`, plus every content chunk), most connected first, ties by
    /// slug bytes, at most `limit`. Under a policy or `count_sources`, a ranking link counts only
    /// when its other page is live, in `count_sources` (when given) and not hidden by the policy,
    /// so a page the caller may not read never moves a count, the order or the limit.
    pub fn read_prefix_candidates(
        &self,
        source_id: &str,
        patterns: &[String],
        limit: usize,
        policy: Option<&PrivacyPolicy>,
        count_sources: Option<&[String]>,
    ) -> Result<Vec<PrefixCandidateRow>> {
        let read = self.read()?;
        let mut owner_only = OwnerOnlyCache::default();
        let mut other_ok: BTreeMap<u64, bool> = BTreeMap::new();
        let mut rows = Vec::new();
        for page in pages_of_source(&*read, source_id)? {
            if page.source_id != source_id
                || page.deleted_at_us.is_some()
                || retired(&page.frontmatter)
                || !patterns.iter().any(|p| sql_like(&page.slug, p))
            {
                continue;
            }
            if let Some(policy) = policy
                && owner_only.page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            let mut count = 0usize;
            for (links, inbound) in [
                (in_links(&*read, page.id)?, true),
                (out_links(&*read, page.id)?, false),
            ] {
                for link in links.iter().filter(|l| ranks(l)) {
                    let other = if inbound {
                        link.from_page_id
                    } else {
                        link.to_page_id
                    };
                    let counts = if policy.is_none() && count_sources.is_none() {
                        true
                    } else {
                        // The far page, and the page that authored the link when it has one, must both be live,
                        // in the counted sources and admitted by the policy.
                        let mut counted = true;
                        for id in std::iter::once(other).chain(link.origin_page_id) {
                            if !counted {
                                break;
                            }
                            counted = if let Some(known) = other_ok.get(&id) {
                                *known
                            } else {
                                let known = match read_page_by_id(&*read, id)? {
                                    Some(o)
                                        if o.deleted_at_us.is_none()
                                            && count_sources
                                                .is_none_or(|s| s.contains(&o.source_id)) =>
                                    {
                                        match policy {
                                            Some(policy) => {
                                                !owner_only.page_hidden(&*read, &o, policy)?
                                            }
                                            None => true,
                                        }
                                    }
                                    _ => false,
                                };
                                other_ok.insert(id, known);
                                known
                            };
                        }
                        counted
                    };
                    if counts {
                        count += 1;
                    }
                }
            }
            count += read_chunks(&*read, page.id)?.len();
            rows.push(PrefixCandidateRow {
                slug: page.slug,
                connection_count: i64::try_from(count).unwrap_or(i64::MAX),
            });
        }
        rows.sort_by(|a, b| {
            b.connection_count
                .cmp(&a.connection_count)
                .then_with(|| a.slug.as_bytes().cmp(b.slug.as_bytes()))
        });
        rows.truncate(limit);
        Ok(rows)
    }

    /// `readPrefixDirs(sourceId, patterns, policy)`: the distinct `split_part(slug, '/', 1)` of the
    /// live, non-retired pages of the source whose slug matches any LIKE pattern and that the page
    /// policy (when given) does not hide, at most two (the SQL sets no order; these come in byte
    /// order).
    pub fn read_prefix_dirs(
        &self,
        source_id: &str,
        patterns: &[String],
        policy: Option<&PrivacyPolicy>,
    ) -> Result<Vec<String>> {
        let read = self.read()?;
        let mut owner_only = OwnerOnlyCache::default();
        let mut dirs = BTreeSet::new();
        for page in pages_of_source(&*read, source_id)? {
            if page.source_id == source_id
                && page.deleted_at_us.is_none()
                && !retired(&page.frontmatter)
                && patterns.iter().any(|p| sql_like(&page.slug, p))
            {
                if let Some(policy) = policy
                    && owner_only.page_hidden(&*read, &page, policy)?
                {
                    continue;
                }
                dirs.insert(page.slug.split('/').next().unwrap_or_default().to_string());
            }
        }
        Ok(dirs.into_iter().take(2).collect())
    }

    /// `readPrefixTitleMatches(sourceId, patterns, title, policy)`: the live, non-retired pages of
    /// the source whose slug matches any LIKE pattern, whose lowered title equals the lowered
    /// `title` and that the page policy (when given) does not hide, at most three (the SQL sets no
    /// order; these come in page order). A hidden page never takes one of the three places.
    pub fn read_prefix_title_matches(
        &self,
        source_id: &str,
        patterns: &[String],
        title: &str,
        policy: Option<&PrivacyPolicy>,
    ) -> Result<Vec<PrefixTitleRow>> {
        let read = self.read()?;
        let mut owner_only = OwnerOnlyCache::default();
        let wanted = pg_lower(title);
        let mut rows = Vec::new();
        for page in pages_of_source(&*read, source_id)? {
            if page.source_id == source_id
                && page.deleted_at_us.is_none()
                && !retired(&page.frontmatter)
                && patterns.iter().any(|p| sql_like(&page.slug, p))
                && pg_lower(&page.title) == wanted
            {
                if let Some(policy) = policy
                    && owner_only.page_hidden(&*read, &page, policy)?
                {
                    continue;
                }
                rows.push(PrefixTitleRow {
                    slug: page.slug,
                    title: page.title,
                });
                if rows.len() == 3 {
                    break;
                }
            }
        }
        Ok(rows)
    }

    /// `readNamedEntitySlugs(sourceId, slugs, policy)`: the live, non-retired pages among `slugs`
    /// in the source that the page policy (when given) does not hide, by slug bytes, at most five.
    pub fn read_named_entity_slugs(
        &self,
        source_id: &str,
        slugs: &[String],
        policy: Option<&PrivacyPolicy>,
    ) -> Result<Vec<String>> {
        let read = self.read()?;
        let mut found = BTreeSet::new();
        for slug in slugs {
            if found.contains(slug) {
                continue;
            }
            let Some(page) = read_page(&*read, source_id, slug)?
                .filter(|p| p.deleted_at_us.is_none() && !retired(&p.frontmatter))
            else {
                continue;
            };
            if let Some(policy) = policy
                && page_hidden(&*read, &page, policy)?
            {
                continue;
            }
            found.insert(page.slug);
        }
        Ok(found.into_iter().take(5).collect())
    }
}
