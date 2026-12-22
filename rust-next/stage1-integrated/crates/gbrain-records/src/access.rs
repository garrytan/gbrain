//! The one place that decides who may read a page. Direct reads, older snapshots and search all come through `Access::may_read`.
//! The rules are those of `docs/guides/access-designations.md`; `tests/access.rs` holds them to answers from the shipped SQL.
//!
//! Rules restrict. A page is read only if every rule over it, its own `readable_by`, its privacy and everything it was made from allow it.

use crate::rows::{Member, Page, Rule, Settings, Source};
use crate::store::Result;
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// A reader no caller can be. What an empty or malformed reader list means.
const NOBODY: &str = "!nobody";
const MEMBER_PAGES: &str = "memory/members/";

/// Keyed hash of a source and a page name.
pub type Name = [u8; 16];

pub fn is_id(s: &str) -> bool {
    let letter = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    s.len() <= 64
        && s.bytes().next().is_some_and(letter)
        && s.bytes()
            .all(|c| letter(c) || matches!(c, b'.' | b'_' | b'-'))
}

/// `Alice`, `member:alice` and `group:team` as `member:alice` and `group:team`. `None` if it names nobody.
pub fn principal(raw: &str) -> Option<String> {
    let v = raw.trim_matches(' ').to_ascii_lowercase();
    let (kind, id) = v
        .split_once(':')
        .filter(|(k, _)| matches!(*k, "member" | "group"))
        .unwrap_or(("member", &v));
    is_id(id).then(|| format!("{kind}:{id}"))
}

/// The readers a `readable_by` value names. Anything but a name or a list of 1 to 256 valid names is readable by nobody.
pub fn readers(value: &Value) -> Vec<String> {
    let list = match value {
        Value::String(_) => std::slice::from_ref(value),
        Value::Array(a) if (1..=256).contains(&a.len()) => a,
        _ => &[],
    };
    let names: Option<BTreeSet<String>> = list
        .iter()
        .map(|v| v.as_str().and_then(principal))
        .collect();
    names
        .filter(|n| !n.is_empty())
        .map_or_else(|| vec![NOBODY.into()], |n| n.into_iter().collect())
}

/// A folder (ends in "/") or the name of one page.
pub fn is_prefix(s: &str) -> bool {
    let part = |p: &str| {
        p.bytes()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            && p.bytes().all(|c| {
                c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
            })
    };
    s.len() <= 512 && !s.contains("..") && s.strip_suffix('/').unwrap_or(s).split('/').all(part)
}
pub fn covers(prefix: &str, slug: &str) -> bool {
    if prefix.is_empty() || prefix.ends_with('/') {
        slug.starts_with(prefix)
    } else {
        slug == prefix
    }
}

/// Who is asking, as the host has authenticated it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Caller {
    /// The command line on the brain's own machine. Reads everything.
    pub local: bool,
    /// The member the credential belongs to.
    pub member: Option<String>,
    /// The people, groups and guests a shared agent speaks for. A page has to be open to all of them.
    pub acting_for: Option<Vec<String>>,
    /// A trusted system named the person. The call reads as that person and nothing widens it.
    pub attested: bool,
    /// A narrow grant: no setting, nor being the owner, relaxes privacy for this call.
    pub strict: bool,
    /// The read decides a write, so nothing a reader alone may see counts.
    pub writing: bool,
    /// Sources the credential may read. `None` for all.
    pub sources: Option<BTreeSet<String>>,
    /// Sources whose private pages it may read too.
    pub private_sources: BTreeSet<String>,
}
impl Caller {
    pub fn local() -> Self {
        Self {
            local: true,
            ..Self::default()
        }
    }
    pub fn member(id: &str) -> Self {
        Self {
            member: Some(id.into()),
            ..Self::default()
        }
    }
}

/// What a caller may read under the members and settings of one snapshot.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Rights {
    local: bool,
    /// One set of names for each person spoken for. Nobody is an empty set.
    who: Vec<BTreeSet<String>>,
    /// The member it reads as, if it reads as one.
    me: Option<String>,
    is_owner: bool,
    owner: bool,
    /// Set for one member reading for itself, when it may read what was made from pages it can read: its own member page.
    lineage: Option<String>,
    /// The owner has opened to itself what is kept to other members.
    open: bool,
    audience_pages: BTreeSet<String>,
    labelled_only: bool,
    hide_private: bool,
    sources: Option<BTreeSet<String>>,
    private_sources: BTreeSet<String>,
}
impl Rights {
    pub fn me(&self) -> Option<&str> {
        self.me.as_deref()
    }
    fn meets(&self, readers: &[String]) -> bool {
        self.who
            .iter()
            .all(|names| readers.iter().any(|r| names.contains(r)))
    }
    fn is_other_member_page(&self, slug: &str) -> bool {
        slug.starts_with(MEMBER_PAGES)
            && self.lineage.as_deref() != Some(slug)
            && !self.audience_pages.contains(slug)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Visibility {
    Unset,
    Private,
    Other,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Made {
    ByHand,
    Atom,
    FromInputs,
    Event,
}

/// What a page's own row says about who may read it, and what it was made from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Labels {
    live: bool,
    source: Arc<str>,
    slug: Arc<str>,
    kind: Arc<str>,
    readers: Option<Vec<String>>,
    visibility: Visibility,
    alias: bool,
    pinned: bool,
    owner_only: bool,
    /// Set for what is left of a purged page.
    record: Option<Record>,
    made: Made,
    /// `source_slug`, `event.depth` and `derived_from`.
    taken_from: Option<Name>,
    meeting: Option<Name>,
    declared: Option<Vec<Name>>,
    name: Name,
    other_names: Vec<(Name, Called)>,
}

/// A purged page leaves its labels, without its source, name and kind, so that who reads the pages made from it is decided as before. No caller ever
/// reads it, and it goes with the last page that needs it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Record {
    /// The pages made from it. For any other page it is as if the purged one had never been.
    pages: BTreeSet<u64>,
    /// The rules that were over it, and whether its folder was closed: they can't be looked up without its name.
    rules: Vec<Rule>,
    shut: bool,
    /// Another member's own page, which no option opens to the owner.
    apart: bool,
    /// The page was purged from newer rows than these, so nothing says who could read it.
    unknown: bool,
    /// Pages saved since by a member who couldn't read the purged one, or may not have. The record closes them to everybody else, and its writer notices nothing.
    writers: BTreeMap<u64, String>,
}

fn text(v: Option<&Value>) -> Option<String> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(v) => Some(v.to_string()),
    }
}

impl Labels {
    pub fn of(page: &Page, name: impl Fn(&str) -> Name) -> Self {
        let f = &page.frontmatter;
        let synthesized = !f["synthesized_by"].is_null();
        let is = |key: &str, words: &[&str]| {
            f[key].as_str().is_some_and(|v| {
                words.contains(
                    &v.trim_matches(|c: char| {
                        c == '\u{feff}' || c.is_whitespace() && c != '\u{85}'
                    })
                    .to_ascii_lowercase()
                    .as_str(),
                )
            })
        };
        Self {
            live: page.deleted_at.is_none(),
            source: page.source.as_str().into(),
            slug: page.slug.as_str().into(),
            kind: page.kind.as_str().into(),
            readers: f.get("readable_by").map(readers),
            visibility: match text(f.get("visibility")) {
                None => Visibility::Unset,
                Some(v) if v == "private" => Visibility::Private,
                Some(_) => Visibility::Other,
            },
            alias: is("access", &["private", "restricted", "confidential"])
                || is(
                    "confidentiality",
                    &["confidential", "secret", "private", "restricted"],
                ),
            pinned: f.get("pinned_question").is_some(),
            owner_only: page.owner_only,
            record: None,
            made: match page.kind.as_str() {
                "atom" => Made::Atom,
                "question" => Made::FromInputs,
                "concept" if synthesized => Made::FromInputs,
                "event"
                    if text(f.get("captured_via"))
                        .is_some_and(|v| v.starts_with("life-chronicle:")) =>
                {
                    Made::Event
                }
                _ => Made::ByHand,
            },
            taken_from: text(f.get("source_slug")).map(|s| name(&s)),
            meeting: text(f["event"].get("depth")).map(|s| name(&s)),
            declared: match f.get("derived_from") {
                Some(Value::Array(all)) => Some(
                    all.iter()
                        .filter_map(|v| text(Some(v)))
                        .map(|s| name(s.strip_suffix(".md").unwrap_or(&s)))
                        .collect(),
                ),
                Some(Value::String(s)) => Some(vec![name(s.strip_suffix(".md").unwrap_or(s))]),
                _ => None,
            },
            name: name(&page.slug),
            other_names: page
                .other_names
                .iter()
                .map(|o| {
                    (
                        name(&o.slug),
                        if o.moved {
                            Called::Before
                        } else {
                            Called::Alias
                        },
                    )
                })
                .collect(),
        }
    }
    /// Private by its own fields. What was made by a program, with no visibility of its own, came from somewhere that may be private.
    fn private(&self, honor_aliases: bool) -> bool {
        self.pinned
            || match self.visibility {
                Visibility::Private => true,
                Visibility::Other => false,
                Visibility::Unset => {
                    matches!(self.made, Made::Atom | Made::FromInputs)
                        || self.alias && honor_aliases
                }
            }
    }
    /// Of a page purged from newer rows than these.
    pub fn unknown(names: Vec<(Name, Called)>, origins: Vec<Name>, pages: BTreeSet<u64>) -> Self {
        Self {
            live: false,
            source: "".into(),
            slug: "".into(),
            kind: "".into(),
            readers: Some(Vec::new()),
            visibility: Visibility::Private,
            alias: false,
            pinned: false,
            owner_only: false,
            record: Some(Record {
                pages,
                shut: true,
                unknown: true,
                ..Record::default()
            }),
            made: Made::ByHand,
            taken_from: None,
            meeting: None,
            declared: Some(origins),
            name: names.first().map_or([0; 16], |n| n.0),
            other_names: names.get(1..).unwrap_or_default().to_vec(),
        }
    }
    /// Stands for a page whose labels can't be read any more.
    pub fn closed() -> Self {
        Self {
            record: None,
            ..Self::unknown(Vec::new(), Vec::new(), BTreeSet::new())
        }
    }
    /// The pages this record is kept for. `None` for a page.
    pub fn kept_for(&self) -> Option<&BTreeSet<u64>> {
        self.record.as_ref().map(|r| &r.pages)
    }
    pub fn keep_for(&mut self, page: u64, unseen_by: Option<&str>) {
        if let Some(r) = &mut self.record {
            r.pages.insert(page);
            if let Some(w) = unseen_by {
                r.writers.insert(page, w.into());
            }
        }
    }
    /// Somebody else's text is on the page now, so its first writer is no longer let in. `None` if nobody was.
    pub fn end_writer(&self, page: u64, by: Option<&str>) -> Option<Self> {
        self.record
            .as_ref()?
            .writers
            .get(&page)
            .filter(|w| by != Some(w))?;
        let mut new = self.clone();
        if let Some(r) = &mut new.record {
            r.writers.remove(&page);
        }
        Some(new)
    }
    pub fn release(&mut self, page: u64) {
        if let Some(r) = &mut self.record {
            r.pages.remove(&page);
            r.writers.remove(&page);
        }
    }
    fn is_writer(&self, r: &Rights, page: u64) -> bool {
        self.record
            .as_ref()
            .and_then(|x| x.writers.get(&page))
            .is_some_and(|w| r.me.as_ref() == Some(w))
    }
    /// Whether what page `of` says now came from this one: not from a purged page that whoever wrote it couldn't read.
    pub fn is_in(&self, of: u64) -> bool {
        self.record
            .as_ref()
            .is_none_or(|r| r.pages.contains(&of) && !r.writers.contains_key(&of))
    }
    /// Names of the pages this one was made from, as far as they decide who reads it.
    pub fn deciding_names(&self) -> impl Iterator<Item = Name> {
        match self.made {
            Made::Atom => self.taken_from,
            Made::Event => self.meeting,
            _ => None,
        }
        .into_iter()
        .chain(self.declared.iter().flatten().copied())
    }
    /// Names of the pages this one was made from.
    pub fn origin_names(&self) -> impl Iterator<Item = Name> {
        self.taken_from
            .into_iter()
            .chain(self.meeting)
            .chain(self.declared.iter().flatten().copied())
    }
    pub fn names(&self) -> impl Iterator<Item = (Name, Called)> {
        std::iter::once((
            self.name,
            if self.live {
                Called::Now
            } else {
                Called::Deleted
            },
        ))
        .chain(self.other_names.iter().copied())
    }
    pub fn kind(&self) -> &str {
        &self.kind
    }
}

/// How a page came by a name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Called {
    Now,
    Deleted,
    Before,
    Alias,
}

/// The other pages a decision may depend on: those of a snapshot, or the newest ones held in memory.
pub trait Pages {
    fn labels(&self, page: u64) -> Result<Option<Arc<Labels>>>;
    fn called(&self, name: &Name) -> Result<Vec<(u64, Called)>>;
    /// The pages a synthesized page was made from.
    fn inputs(&self, page: u64) -> Result<Vec<u64>>;

    /// What has the name, as far as page `of` was made from it.
    fn named(&self, of: u64, name: Option<Name>, how: &[Called]) -> Result<Vec<Arc<Labels>>> {
        let mut out = Vec::new();
        if let Some(n) = name {
            for (id, h) in self.called(&n)? {
                if how.contains(&h) {
                    out.extend(
                        self.labels(id)?
                            .filter(|l| l.kept_for().is_none_or(|p| p.contains(&of))),
                    );
                }
            }
        }
        Ok(out)
    }
}
/// The other pages as an older version of page `id` has them: its names lead to what had them then, not to a page that took one since.
struct AtVersion<'a, P> {
    pages: &'a P,
    id: u64,
    version: &'a Labels,
    made_from: &'a [(Option<Name>, u64)],
}
impl<P: Pages> Pages for AtVersion<'_, P> {
    fn labels(&self, page: u64) -> Result<Option<Arc<Labels>>> {
        self.pages.labels(page)
    }
    fn called(&self, name: &Name) -> Result<Vec<(u64, Called)>> {
        if !self.version.deciding_names().any(|n| n == *name) {
            return self.pages.called(name);
        }
        Ok(self
            .made_from
            .iter()
            .filter(|(n, _)| n.as_ref() == Some(name))
            .map(|(_, p)| (*p, Called::Now))
            .collect())
    }
    fn inputs(&self, page: u64) -> Result<Vec<u64>> {
        if page == self.id {
            Ok(self
                .made_from
                .iter()
                .filter(|(n, _)| n.is_none())
                .map(|(_, p)| *p)
                .collect())
        } else {
            self.pages.inputs(page)
        }
    }
}
const ANY: &[Called] = &[Called::Now, Called::Deleted, Called::Before, Called::Alias];
const ITS_OWN: &[Called] = &[Called::Now, Called::Deleted, Called::Before];
const CURRENT: &[Called] = &[Called::Now, Called::Deleted];

/// Members, rules, sources and settings as one snapshot sees them.
#[derive(Debug, Default)]
pub struct Access {
    pub members: BTreeMap<String, Member>,
    pub rules: BTreeMap<(String, String), Rule>,
    pub sources: BTreeMap<String, Source>,
    pub settings: Settings,
    by_prefix: HashMap<String, HashMap<String, Vec<Rule>>>,
}

impl Access {
    pub fn new(
        members: Vec<Member>,
        rules: Vec<Rule>,
        sources: Vec<Source>,
        settings: Settings,
    ) -> Self {
        let mut a = Self {
            settings,
            ..Self::default()
        };
        for m in members {
            a.members.insert(m.id.clone(), m);
        }
        for s in sources {
            a.sources.insert(s.id.clone(), s);
        }
        for r in rules {
            a.by_prefix
                .entry(r.source.clone())
                .or_default()
                .entry(r.prefix.clone())
                .or_default()
                .push(r.clone());
            a.rules.insert((r.source.clone(), r.id.clone()), r);
        }
        a
    }

    /// `None` for a caller that reads nothing: its member is disabled or unknown, or it speaks for somebody who is.
    pub fn rights(&self, caller: &Caller) -> Option<Rights> {
        if caller.local {
            return Some(Rights {
                local: true,
                ..Rights::default()
            });
        }
        let live = |id: &str| self.members.get(id).filter(|m| !m.disabled);
        let names = |m: &Member| -> BTreeSet<String> {
            std::iter::once(format!("member:{}", m.id))
                .chain(m.groups.iter().map(|g| format!("group:{g}")))
                .collect()
        };
        let bound = match &caller.member {
            Some(id) => Some(live(id)?),
            None => None,
        };
        let who: Vec<BTreeSet<String>> = match &caller.acting_for {
            None => vec![bound.map(names).unwrap_or_default()],
            Some(all) => all
                .iter()
                .map(|p| match p.split_once(':') {
                    Some(("member", id)) => live(id).map(names),
                    Some(("group", _)) => Some(BTreeSet::from([p.clone()])),
                    _ => (p == "guest").then(BTreeSet::new),
                })
                .collect::<Option<_>>()?,
        };
        if who.is_empty() {
            return None;
        }
        let one = match caller.acting_for.as_deref() {
            None => bound.map(|m| m.id.as_str()),
            Some([p]) => p.strip_prefix("member:"),
            Some(_) => None,
        };
        let alone = caller.acting_for.is_none() || one.is_some();
        let s = &self.settings;
        let is_owner = bound.is_some_and(|m| s.owner == m.id && one == Some(&m.id));
        let lineage = one.filter(|_| {
            !caller.writing && !caller.attested && (is_owner || s.members_read_lineage)
        });
        let strict = caller.strict || caller.attested;
        let owner = is_owner && !strict;
        let labelled = |m: &Member| m.labelled_only && m.id != s.owner;
        Some(Rights {
            local: false,
            owner,
            is_owner,
            me: one.map(Into::into),
            lineage: lineage.map(|id| format!("{MEMBER_PAGES}{id}")),
            open: owner && lineage.is_some() && s.owner_reads_restricted,
            audience_pages: if owner && lineage.is_some() {
                self.members
                    .values()
                    .filter(|m| m.audience && !m.disabled)
                    .map(|m| format!("{MEMBER_PAGES}{}", m.id))
                    .collect()
            } else {
                BTreeSet::new()
            },
            labelled_only: bound.is_some_and(labelled)
                || caller.acting_for.iter().flatten().any(|p| {
                    p.strip_prefix("member:")
                        .and_then(live)
                        .is_some_and(labelled)
                }),
            hide_private: strict || !owner && !(alone && s.private_pages_open),
            sources: caller.sources.clone(),
            private_sources: if alone && !strict {
                caller.private_sources.clone()
            } else {
                BTreeSet::new()
            },
            who,
        })
    }

    /// Every rule over a page: one for each folder above it, and any for the page itself.
    fn rules_over<'a>(&'a self, p: &'a Labels) -> impl Iterator<Item = &'a Rule> {
        let slug = &*p.slug;
        p.record.iter().flat_map(|r| &r.rules).chain(
            self.by_prefix
                .get(&*p.source)
                .into_iter()
                .flat_map(move |by| {
                    slug.match_indices('/')
                        .map(|(i, _)| &slug[..=i])
                        .chain([slug])
                        .filter_map(|p| by.get(p))
                        .flatten()
                }),
        )
    }
    /// Under a folder whose rules are being changed or can't be read. Nobody reads it until that is over.
    fn closed(&self, p: &Labels) -> bool {
        p.record.as_ref().is_some_and(|r| r.shut)
            || self
                .sources
                .get(&*p.source)
                .is_some_and(|s| s.closed.iter().any(|c| covers(c, &p.slug)))
    }
    fn is_owner_only(&self, p: &Labels) -> bool {
        p.owner_only || self.sources.get(&*p.source).is_some_and(|s| s.owner_only)
    }
    /// Open to some callers only, in a way that what was made from it inherits.
    fn restricted(&self, p: &Labels) -> bool {
        p.readers.is_some() || self.rules_over(p).any(|r| !r.raw_only) || self.closed(p)
    }

    /// Everything a page was made from, one step back, and for a synthesized page what its inputs were taken from.
    fn origins(&self, id: u64, p: &Labels, pages: &impl Pages) -> Result<Vec<Arc<Labels>>> {
        let mut out = match p.made {
            Made::Atom => pages.named(id, p.taken_from, ANY)?,
            Made::Event => pages.named(id, p.meeting, ANY)?,
            Made::ByHand | Made::FromInputs => Vec::new(),
        };
        if p.made == Made::FromInputs {
            for (n, i) in self.inputs(id, pages)? {
                out.extend(pages.named(n, i.taken_from, ANY)?);
                out.push(i);
            }
        }
        for n in p.declared.iter().flatten() {
            out.extend(pages.named(id, Some(*n), ANY)?);
        }
        Ok(out)
    }
    fn inputs(&self, id: u64, pages: &impl Pages) -> Result<Vec<(u64, Arc<Labels>)>> {
        pages
            .inputs(id)?
            .into_iter()
            .filter_map(|i| pages.labels(i).map(|l| l.map(|l| (i, l))).transpose())
            .collect()
    }

    pub fn may_read(&self, r: &Rights, id: u64, p: &Labels, pages: &impl Pages) -> Result<bool> {
        if !p.live || r.sources.as_ref().is_some_and(|s| !s.contains(&*p.source)) {
            return Ok(false);
        }
        if r.local {
            return Ok(true);
        }
        if !r.owner && self.is_owner_only(p)
            || self.closed(p)
            || !self.allows(r, p, true)
            || !self.origins_allow(r, id, p, pages)?
        {
            return Ok(false);
        }
        if r.labelled_only
            && !self.names_caller(r, p)
            && !(r.lineage.is_some() && self.origins_name_caller(r, id, p, pages)?)
        {
            return Ok(false);
        }
        Ok(!r.hide_private
            || r.private_sources.contains(&*p.source) && !p.pinned
            || !self.private(r, id, p, pages)?)
    }

    fn origins_allow(&self, r: &Rights, id: u64, p: &Labels, pages: &impl Pages) -> Result<bool> {
        if !r.owner
            && matches!(&*p.kind, "concept" | "question")
            && self
                .inputs(id, pages)?
                .iter()
                .any(|(_, i)| self.is_owner_only(i))
        {
            return Ok(false);
        }
        for o in self.origins(id, p, pages)? {
            let shut = if r.lineage.is_some() {
                self.closed(&o) || !self.allows(r, &o, false)
            } else {
                self.restricted(&o)
            };
            if shut && !o.is_writer(r, id) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// An older version of a page is read by who may read the page, if the version itself and what it was made from allow it too. Of a purged page that
    /// left no record for this one, nobody knows any more who could read it.
    pub fn may_read_version(
        &self,
        r: &Rights,
        id: u64,
        p: &Labels,
        version: &Labels,
        made_from: &[(Option<Name>, u64)],
        pages: &impl Pages,
    ) -> Result<bool> {
        if !self.may_read(r, id, p, pages)? {
            return Ok(false);
        }
        if r.local {
            return Ok(true);
        }
        let listed = version.readers.as_ref().is_none_or(|v| r.meets(v))
            || r.audience_pages.contains(&*p.slug)
            || r.open && !r.is_other_member_page(&p.slug);
        let labelled = !r.labelled_only
            || version
                .readers
                .as_ref()
                .is_some_and(|v| self.names_one(r, v))
            || self.rule_names_caller(r, p)
            || r.lineage.is_some() && self.origins_name_caller(r, id, p, pages)?;
        if !listed || !labelled {
            return Ok(false);
        }
        for (_, o) in made_from {
            if pages
                .labels(*o)?
                .is_none_or(|o| o.kept_for().is_some_and(|p| !p.contains(&id)))
            {
                return Ok(false);
            }
        }
        let then = AtVersion {
            pages,
            id,
            version,
            made_from,
        };
        Ok(self.origins_allow(r, id, version, &then)?
            && (!r.hide_private
                || !version.pinned
                    && (r.private_sources.contains(&*p.source) && !p.pinned
                        || !self.private(r, id, version, &then)?)))
    }

    /// Its own readers and every rule over it name everyone the caller speaks for, or the owner reads what is kept for others. `own`: the page itself is
    /// read, so raw-only rules count.
    fn allows(&self, r: &Rights, p: &Labels, own: bool) -> bool {
        r.open && !r.is_other_member_page(&p.slug) && !p.record.as_ref().is_some_and(|x| x.apart)
            || (p.readers.as_ref().is_none_or(|v| r.meets(v))
                || r.audience_pages.contains(&*p.slug))
                && self
                    .rules_over(p)
                    .all(|x| !own && x.raw_only || r.meets(&x.readable_by))
    }

    fn names_one(&self, r: &Rights, readers: &[String]) -> bool {
        r.who.iter().any(|w| readers.iter().any(|x| w.contains(x)))
    }
    fn rule_names_caller(&self, r: &Rights, p: &Labels) -> bool {
        self.rules_over(p).any(|x| r.meets(&x.readable_by))
    }
    fn names_caller(&self, r: &Rights, p: &Labels) -> bool {
        p.readers.as_ref().is_some_and(|v| self.names_one(r, v)) || self.rule_names_caller(r, p)
    }
    /// It was made from something, and all of that names the caller.
    fn origins_name_caller(
        &self,
        r: &Rights,
        id: u64,
        p: &Labels,
        pages: &impl Pages,
    ) -> Result<bool> {
        // What a purged page left can only close. That it named the caller opens nothing.
        let all = |found: Vec<Arc<Labels>>| {
            found.iter().any(|o| o.record.is_none())
                && found.iter().all(|o| self.names_caller(r, o))
        };
        let made = match p.made {
            Made::ByHand => None,
            Made::Atom => Some(all(pages.named(id, p.taken_from, ANY)?)),
            Made::Event => Some(all(pages.named(id, p.meeting, ANY)?)),
            Made::FromInputs => {
                let inputs = self.inputs(id, pages)?;
                let mut ok = !inputs.is_empty();
                for (n, i) in &inputs {
                    ok &= i.record.is_none() && self.names_caller(r, i)
                        || i.made == Made::Atom && all(pages.named(*n, i.taken_from, ANY)?);
                }
                Some(ok)
            }
        };
        let mut declared = p.declared.as_ref().map(|d| !d.is_empty());
        for n in p.declared.iter().flatten() {
            if !all(pages.named(id, Some(*n), ANY)?) {
                declared = Some(false);
            }
        }
        Ok(made.or(declared).is_some() && made.unwrap_or(true) && declared.unwrap_or(true))
    }

    /// Private by its own fields or by what it was made from.
    fn private(&self, r: &Rights, id: u64, p: &Labels, pages: &impl Pages) -> Result<bool> {
        let honor = !self.settings.ignore_aliases;
        let is_private = |found: Vec<Arc<Labels>>| {
            found
                .iter()
                .any(|o| o.visibility == Visibility::Private && !o.is_writer(r, id))
        };
        let declared = |id: u64, p: &Labels| -> Result<bool> {
            for n in p.declared.iter().flatten() {
                if is_private(pages.named(id, Some(*n), ITS_OWN)?) {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        if p.private(honor) || declared(id, p)? {
            return Ok(true);
        }
        Ok(match p.made {
            Made::ByHand => false,
            Made::Atom => is_private(pages.named(id, p.taken_from, ITS_OWN)?),
            Made::FromInputs => {
                for (n, i) in self.inputs(id, pages)? {
                    if i.visibility == Visibility::Private
                        || i.visibility == Visibility::Unset && i.made == Made::Atom
                        || is_private(pages.named(n, i.taken_from, ITS_OWN)?)
                    {
                        return Ok(true);
                    }
                }
                false
            }
            // An event whose meeting is missing may have come from a private one.
            Made::Event => {
                let mut found = false;
                for (m, how) in p.meeting.map_or(Ok(Vec::new()), |n| pages.called(&n))? {
                    let Some(l) = pages.labels(m)?.filter(|l| {
                        CURRENT.contains(&how) && l.kept_for().is_none_or(|p| p.contains(&id))
                    }) else {
                        continue;
                    };
                    if !l.is_writer(r, id) && l.private(honor) || declared(m, &l)? {
                        return Ok(true);
                    }
                    found |= l.record.is_none();
                }
                !found
            }
        })
    }

    /// What a page leaves when it is purged, for the pages made from it.
    pub fn left_by(&self, p: &Labels, pages: BTreeSet<u64>) -> Labels {
        let rules = self
            .rules_over(p)
            .map(|r| Rule {
                readable_by: r.readable_by.clone(),
                raw_only: r.raw_only,
                ..Rule::default()
            })
            .collect();
        let record = Record {
            pages,
            rules,
            shut: self.closed(p),
            apart: p.slug.starts_with(MEMBER_PAGES),
            ..Record::default()
        };
        Labels {
            live: false,
            source: "".into(),
            slug: "".into(),
            kind: "".into(),
            owner_only: self.is_owner_only(p),
            record: Some(record),
            ..p.clone()
        }
    }
    /// Whether a page saved by `by` that names a purged one is kept closed by its record. A writer who couldn't read the purged page must not find out
    /// that there was one, so it counts only where a page made from it was before, or for the owner, who may save what others wrote. It never counts
    /// against that writer.
    pub fn counts_for(
        &self,
        record: u64,
        p: &Labels,
        source: &str,
        by: Option<&Caller>,
        was_made: bool,
        pages: &impl Pages,
    ) -> Result<Option<Option<String>>> {
        let Some(by) = by.filter(|c| !c.local) else {
            return Ok(Some(None));
        };
        let Some(r) = self.rights(by) else {
            return Ok(was_made.then_some(None));
        };
        let unknown = p.record.as_ref().is_some_and(|x| x.unknown);
        if !unknown
            && self.may_read(
                &r,
                record,
                &Labels {
                    live: true,
                    source: source.into(),
                    ..p.clone()
                },
                pages,
            )?
        {
            return Ok(Some(None));
        }
        Ok((was_made || unknown || r.is_owner).then_some(r.me))
    }
}

/// The newest committed state, held in memory and moved with each commit: what search ranks within, and what every read is checked against.
#[derive(Default)]
pub struct Newest {
    pub version: u64,
    pub access: Arc<Access>,
    pages: HashMap<u32, Arc<Labels>>,
    by_name: HashMap<Name, u32>,
    by_other_name: HashMap<Name, Vec<(u32, Called)>>,
    inputs: HashMap<u32, Vec<u32>>,
    /// The other way round: what was made from a page, and from whatever has a name.
    outputs: HashMap<u32, Vec<u32>>,
    taken: HashMap<Name, Vec<u32>>,
    pub by_kind: HashMap<Arc<str>, RoaringBitmap>,
    shared: HashSet<Arc<str>>,
    /// The pages each caller may read, made when it first asks and then kept up to date. At most `KEPT`.
    readable: Mutex<HashMap<Rights, Arc<RoaringBitmap>>>,
}
const KEPT: usize = 256;

impl Pages for Newest {
    fn labels(&self, page: u64) -> Result<Option<Arc<Labels>>> {
        Ok(self.pages.get(&(page as u32)).cloned())
    }
    fn called(&self, name: &Name) -> Result<Vec<(u64, Called)>> {
        Ok(self
            .by_name
            .get(name)
            .map(|p| (u64::from(*p), Called::Now))
            .into_iter()
            .chain(
                self.by_other_name
                    .get(name)
                    .into_iter()
                    .flatten()
                    .map(|(p, h)| (u64::from(*p), *h)),
            )
            .collect())
    }
    fn inputs(&self, page: u64) -> Result<Vec<u64>> {
        Ok(self
            .inputs
            .get(&(page as u32))
            .into_iter()
            .flatten()
            .map(|p| u64::from(*p))
            .collect())
    }
}

/// One page as a commit left it: `None` when there is nothing of it any more. `inputs` if they changed.
pub struct Moved {
    pub page: u64,
    pub labels: Option<Labels>,
    pub inputs: Option<Vec<u64>>,
}

fn forget<K: std::hash::Hash + Eq, V>(
    map: &mut HashMap<K, Vec<V>>,
    key: &K,
    gone: impl Fn(&V) -> bool,
) {
    if let Some(v) = map.get_mut(key) {
        v.retain(|x| !gone(x));
        if v.is_empty() {
            map.remove(key);
        }
    }
}

impl Newest {
    pub fn may_read(&self, r: &Rights, page: u64) -> Result<bool> {
        self.pages
            .get(&(page as u32))
            .map_or(Ok(false), |p| self.access.may_read(r, page, p, self))
    }

    /// The pages this caller may read. The first time costs one look at every page.
    pub fn readable(&self, caller: &Caller) -> Result<Arc<RoaringBitmap>> {
        let Some(r) = self.access.rights(caller) else {
            return Ok(Arc::default());
        };
        if let Some(set) = self.readable.lock().unwrap().get(&r) {
            return Ok(set.clone());
        }
        let mut ids = Vec::new();
        for (id, p) in &self.pages {
            if self.access.may_read(&r, u64::from(*id), p, self)? {
                ids.push(*id);
            }
        }
        ids.sort_unstable();
        let set = Arc::new(RoaringBitmap::from_sorted_iter(ids).expect("sorted"));
        let mut kept = self.readable.lock().unwrap();
        if kept.len() >= KEPT {
            kept.clear();
        }
        kept.insert(r, set.clone());
        Ok(set)
    }

    pub fn update(&mut self, moved: Vec<Moved>, access: Option<Access>) -> Result<()> {
        let mut touched = BTreeSet::new();
        if let Some(new) = access {
            let old = std::mem::replace(&mut self.access, Arc::new(new));
            let new = &self.access;
            if old.sources != new.sources
                || old.settings.ignore_aliases != new.settings.ignore_aliases
            {
                self.readable.get_mut().unwrap().clear();
            }
            let changed: Vec<&Rule> = old
                .rules
                .iter()
                .filter(|(k, r)| new.rules.get(k) != Some(r))
                .chain(
                    new.rules
                        .iter()
                        .filter(|(k, r)| old.rules.get(k) != Some(r)),
                )
                .map(|(_, r)| r)
                .collect();
            if !changed.is_empty() && !self.readable.get_mut().unwrap().is_empty() {
                touched.extend(
                    self.pages
                        .iter()
                        .filter(|(_, p)| {
                            changed
                                .iter()
                                .any(|r| r.source == *p.source && covers(&r.prefix, &p.slug))
                        })
                        .map(|(id, _)| *id),
                );
                self.add_made_from(&mut touched);
            }
        }
        // What was made from a page depends on it under its old names and its new ones.
        let mut pages: BTreeSet<u32> = moved.iter().map(|m| m.page as u32).collect();
        self.add_made_from(&mut pages);
        for m in moved {
            self.set(m);
        }
        self.add_made_from(&mut pages);
        touched.extend(pages);
        let kept = std::mem::take(self.readable.get_mut().unwrap());
        for (r, mut set) in kept {
            for id in &touched {
                let may = self.may_read(&r, u64::from(*id))?;
                if may != set.contains(*id) {
                    let set = Arc::make_mut(&mut set);
                    if may {
                        set.insert(*id);
                    } else {
                        set.remove(*id);
                    }
                }
            }
            self.readable.get_mut().unwrap().insert(r, set);
        }
        Ok(())
    }
    /// Two steps: a synthesized page depends on what its inputs were taken from, and an event on what its meeting was made from.
    fn add_made_from(&self, pages: &mut BTreeSet<u32>) {
        let mut last: Vec<u32> = pages.iter().copied().collect();
        for _ in 0..2 {
            let next: Vec<u32> = last
                .iter()
                .flat_map(|id| {
                    self.outputs.get(id).into_iter().flatten().chain(
                        self.pages
                            .get(id)
                            .into_iter()
                            .flat_map(|p| p.names())
                            .filter_map(|(n, _)| self.taken.get(&n))
                            .flatten(),
                    )
                })
                .copied()
                .collect();
            last = next.into_iter().filter(|id| pages.insert(*id)).collect();
        }
    }
    /// One page while the store opens, when nobody has asked for anything yet.
    pub fn set(&mut self, m: Moved) {
        let id = m.page as u32;
        if let Some(old) = self.pages.remove(&id) {
            if self.by_name.get(&old.name) == Some(&id) {
                self.by_name.remove(&old.name);
            }
            for (n, _) in old.names() {
                forget(&mut self.by_other_name, &n, |(p, _)| *p == id);
            }
            for n in old.origin_names() {
                forget(&mut self.taken, &n, |p| *p == id);
            }
            if let Some(set) = self.by_kind.get_mut(&old.kind) {
                set.remove(id);
            }
        }
        if m.inputs.is_some() {
            for i in self.inputs.remove(&id).unwrap_or_default() {
                forget(&mut self.outputs, &i, |p| *p == id);
            }
        }
        for i in m.inputs.into_iter().flatten() {
            self.inputs.entry(id).or_default().push(i as u32);
            self.outputs.entry(i as u32).or_default().push(id);
        }
        let Some(mut p) = m.labels else { return };
        for word in [&mut p.source, &mut p.kind] {
            if let Some(w) = self.shared.get(word) {
                *word = w.clone();
            } else {
                self.shared.insert(word.clone());
            }
        }
        for (n, how) in p.names() {
            if how == Called::Now {
                self.by_name.insert(n, id);
            } else {
                self.by_other_name.entry(n).or_default().push((id, how));
            }
        }
        for n in p.origin_names() {
            self.taken.entry(n).or_default().push(id);
        }
        if p.live {
            self.by_kind.entry(p.kind.clone()).or_default().insert(id);
        }
        self.pages.insert(id, Arc::new(p));
    }
}
