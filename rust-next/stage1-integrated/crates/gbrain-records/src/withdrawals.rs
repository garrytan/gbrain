//! Withdrawals as files in a source's repository, one for each, so that a claim nobody should see again stays away in every copy of the notes and after
//! a rebuild. `src/core` writes and reads the same files. They hold a hash of the words and never the words.

use crate::facts::{fingerprint, first_fingerprint, names_of_subject};
use crate::follow::Content;
use crate::rows::{Fact, Page, Withdrawal};
use crate::store::{Reader, Result, STORE, Tables, WITHDRAWN_IN_FILE, hex, key};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub const FOLDER: &str = ".gbrain/withdrawals/";

impl Withdrawal {
    /// A claim about `subject`, a page or `*` for every page. `day` is today in UTC.
    pub fn of(source: &str, visibility: &str, subject: &str, claim: &str, day: &str) -> Self {
        Self {
            source: source.into(),
            visibility: visibility.into(),
            subject: subject.into(),
            fingerprint: fingerprint(claim),
            withdrawn_on: day.into(),
        }
    }
    /// The same in every copy, so that two that withdraw the same claim know it.
    pub fn id(&self) -> String {
        let what = [&*self.visibility, &self.subject, &self.fingerprint].join("\n");
        hex(&Sha256::digest(what))[..32].into()
    }
    /// With the day in it, so that two copies never write different bytes to one file.
    pub fn path(&self) -> String {
        let id = self.id();
        format!("{FOLDER}{}/{id}-{}.md", &id[..2], self.withdrawn_on)
    }
    pub fn text(&self) -> String {
        format!(
            "---\nvisibility: {}\nsubject: {}\nfingerprint: \"{}\"\nwithdrawn_on: \"{}\"\n---\n",
            self.visibility,
            serde_json::Value::from(&*self.subject),
            self.fingerprint,
            self.withdrawn_on
        )
    }
    /// Whether it's of these words.
    pub fn is_of(&self, claim: &str) -> bool {
        self.fingerprint == fingerprint(claim)
    }
}

impl<T: Tables> Reader<T> {
    pub(crate) fn withdrawal_at(&self, source: &str, path: &str) -> u64 {
        self.id_of(&["withdrawal", source, path])
    }
    pub(crate) fn withdrawn_key(&self, w: &Withdrawal, at: u64) -> Vec<u8> {
        let prefix = self.withdrawn_prefix(&w.source, &w.visibility, &w.fingerprint);
        [&prefix[..], &at.to_be_bytes()].concat()
    }
    fn withdrawn_prefix(&self, source: &str, visibility: &str, fingerprint: &str) -> Vec<u8> {
        let hash = self
            .names
            .hash(&["in file", source, visibility, fingerprint]);
        key(WITHDRAWN_IN_FILE, &[&hash])
    }
    /// The files that withdraw a claim with this print, for whomever.
    pub(crate) fn withdrawn_with(
        &self,
        source: &str,
        visibility: &str,
        fingerprint: &str,
    ) -> Result<Vec<Withdrawal>> {
        let rows = self.under(&self.withdrawn_prefix(source, visibility, fingerprint))?;
        let rows = rows
            .into_iter()
            .filter_map(|n| self.get(STORE, n).transpose());
        rows.collect()
    }
    /// Whether there is a file for it already. Then none is written.
    pub fn is_withdrawn_in_file(&self, w: &Withdrawal) -> Result<bool> {
        let all = self.withdrawn_with(&w.source, &w.visibility, &w.fingerprint)?;
        Ok(all.iter().any(|o| o.subject == w.subject))
    }
    /// Whether it takes away what this fact says, whoever reads that.
    pub fn withdraws(&self, w: &Withdrawal, f: &Fact) -> Result<bool> {
        Ok(w.is_of(&f.text)
            && (w.subject == "*"
                || (self.subject_of(f)?).is(&self.subject(&w.source, &w.subject)?)))
    }
    /// Those of a source. If one has files of several days, the first one counts.
    fn withdrawals(&self, source: &str) -> Result<Vec<Withdrawal>> {
        let mut all = self.all_withdrawals()?;
        all.retain(|w| w.source == source);
        Ok(all)
    }
    /// Those of every source, always in the same order.
    pub fn all_withdrawals(&self) -> Result<Vec<Withdrawal>> {
        let all = self.children::<Withdrawal>(STORE)?.into_iter().map(|w| w.1);
        let mut all: Vec<_> = all.collect();
        all.sort_by_cached_key(|w| (w.source.clone(), w.path()));
        all.dedup_by_key(|w| (w.source.clone(), w.id()));
        Ok(all)
    }
    /// The pages of a source that facts are on or were, by all of their names.
    pub fn have_facts(&self, source: &str, among: &BTreeSet<String>) -> Result<BTreeSet<String>> {
        if among.is_empty() {
            return Ok(BTreeSet::new());
        }
        let withdrawn: BTreeSet<String> = (self.withdrawals(source)?.iter())
            .flat_map(|w| names_of_subject(&w.subject))
            .collect();
        let mut out = BTreeSet::new();
        for slug in among {
            let page = self.page_meant(source, slug, true)?;
            let row = page.map_or(Ok(None), |p| self.get::<Page>(p, 0))?;
            let mut names = row.iter().flat_map(|r| &r.other_names).map(|n| &n.slug);
            if page.map_or(Ok(false), |p| self.facts_of(p).map(|f| !f.is_empty()))?
                || withdrawn.contains(slug)
                || names.any(|n| withdrawn.contains(n))
            {
                out.insert(slug.clone());
            }
        }
        Ok(out)
    }
    /// The names that withdrawals say and no page has or had, as far as the store knows. Somebody may have moved it before.
    pub fn withdrawn_from_nobody(&self, source: &str) -> Result<BTreeSet<String>> {
        let mut out = BTreeSet::new();
        for w in self.withdrawals(source)? {
            if w.subject != "*" && self.page_meant(source, &w.subject, true)?.is_none() {
                out.insert(w.subject);
            }
        }
        Ok(out)
    }
    /// Those that have to go with a page into another source: about it, and of what it says.
    pub fn withdrawals_with(
        &self,
        source: &str,
        slug: &str,
        c: &Content,
    ) -> Result<Vec<Withdrawal>> {
        let prints = |f: &(Fact, _)| [fingerprint(&f.0.text), first_fingerprint(&f.0.text)];
        let said: BTreeSet<String> = c.facts.iter().flat_map(prints).collect();
        let mut all = self.withdrawals(source)?;
        all.retain(|w| w.subject == slug || said.contains(&w.fingerprint));
        Ok(all)
    }
    /// Those about one page. When it gets another name, a file with that name in it has to go with it.
    pub fn withdrawals_about(&self, source: &str, subject: &str) -> Result<Vec<Withdrawal>> {
        let mut all = self.withdrawals(source)?;
        all.retain(|w| w.subject == subject);
        Ok(all)
    }
}
