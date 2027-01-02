//! The pages that somebody may read, by when they were changed or by name, without what they say.

use crate::brain::Brain;
use crate::links::Told;
use crate::lookup::{After, Sort};
use gbrain_records::access::Caller;
use gbrain_records::rows::Page;
use gbrain_records::store::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Listing {
    /// Only pages of this type.
    pub kind: Option<String>,
    pub tag: Option<String>,
    /// Only pages whose slug begins with one of these.
    pub prefixes: Vec<String>,
    /// Fields that have to be one of these, or a list that has one of them.
    pub fields: BTreeMap<String, Vec<Value>>,
    pub sort: Sort,
    pub after: Option<After>,
    pub offset: usize,
    pub limit: usize,
}

/// Where he is in what is new. Pages and facts each go on from their own place.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct News {
    pub pages: After,
    /// The second that the last fact was saved in, and its id.
    pub facts: (i64, Option<String>),
    /// Of the pages, and of the facts.
    pub limit: usize,
}
impl Listing {
    fn fits(&self, page: &Page) -> bool {
        let has = |field: &Value, one: &Value| is_same(field, one) || field.as_array().is_some_and(|all| all.iter().any(|v| is_same(v, one)));
        let tag = |t: &String| page.frontmatter["tags"].as_array().is_some_and(|all| all.iter().any(|v| v == t));
        let field = |(name, any): (&String, &Vec<Value>)| page.frontmatter.get(name).is_some_and(|v| any.iter().any(|one| has(v, one)));
        self.tag.as_ref().is_none_or(tag) && self.fields.iter().all(field)
    }
}
/// 2 and 2.0 are the same number.
fn is_same(a: &Value, b: &Value) -> bool {
    a == b || a.is_number() && a.as_f64() == b.as_f64()
}

impl Brain {
    pub(crate) fn news(&self, caller: &Caller, n: &News, now: u64) -> Result<Told> {
        let pages = self.listing(caller, &Listing { sort: Sort::UpdatedAsc, after: Some(n.pages.clone()), limit: n.limit, ..Listing::default() })?;
        let (at, last) = &n.facts;
        Ok(Told { facts: self.saved_since(caller, *at, last.as_deref(), n.limit, now)?, ..pages })
    }

    pub(crate) fn listing(&self, caller: &Caller, l: &Listing) -> Result<Told> {
        let store = self.records.store();
        let snapshot = store.snapshot()?;
        let newest = store.newest();
        let readable = newest.readable(caller);
        let of_kind = l.kind.as_ref().map(|k| newest.by_kind.get(k).map_or_else(Default::default, |pages| pages & &*readable));
        let within = of_kind.as_ref().unwrap_or(&readable);
        let mut told = Told::default();
        if of_kind.as_ref().is_some_and(|pages| pages.is_empty()) {
            let counts = newest.by_kind.iter().map(|(k, pages)| (k.clone(), pages.intersection_len(&readable)));
            let mut types: Vec<_> = counts.filter(|(k, n)| *n > 0 && !k.is_empty()).collect();
            types.sort_by_cached_key(|(k, n)| (Reverse(*n), k.clone()));
            told.types = Some(types);
            return Ok(told);
        }
        drop(newest);
        // What a page says of itself isn't in the lookup, so any number of them may have to be read.
        let reads_all = l.tag.is_some() || !l.fields.is_empty();
        let until = l.offset.saturating_add(l.limit);
        let all = self.lookup.listed(within, l.sort, &l.prefixes, l.after.as_ref(), if reads_all { usize::MAX } else { until });
        let mut skip = l.offset;
        for page in all.into_iter().skip(if reads_all { 0 } else { std::mem::take(&mut skip) }) {
            if told.rows.len() == l.limit {
                break;
            }
            let Some(p) = snapshot.read_page(caller, page.into())?.filter(|p| l.fits(p)) else { continue };
            if skip > 0 {
                skip -= 1;
                continue;
            }
            told.rows.push(json!({ "slug": p.slug, "source_id": p.source, "type": p.kind, "title": p.title, "updated_at": p.updated_at, "trust_tier": p.trust }));
        }
        Ok(told)
    }
}
