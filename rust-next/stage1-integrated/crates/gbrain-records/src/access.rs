//! Who is in. The owner decides who gets into the brain and which sources each member and each credential may read, and whoever is in reads those sources.
//! Only what is marked private is for whom it belongs to alone.

use crate::rows::{Member, Settings, Source};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub fn is_id(s: &str) -> bool {
    let letter = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    s.len() <= 64
        && s.bytes().next().is_some_and(letter)
        && s.bytes()
            .all(|c| letter(c) || matches!(c, b'.' | b'_' | b'-'))
}

/// Who is asking, as the host has authenticated it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Caller {
    /// The command line on the brain's own machine. Reads everything, or all of `sources` if there are any.
    pub local: bool,
    /// The member the credential belongs to.
    pub member: Option<String>,
    /// The people, groups and guests a shared agent speaks for: `member:alice`, `group:team`, `guest`. It reads what all of them may read, what is
    /// private to one it speaks for alone included, and nothing for a member who isn't in. So the host takes this only from a credential that the owner
    /// lets speak for others.
    pub acting_for: Option<Vec<String>>,
    /// Sources the credential covers. It never opens one that its member may not read. `None` is all, but a credential that belongs to no member has to name them.
    pub sources: Option<BTreeSet<String>>,
    /// He doesn't want to hear of what is marked private, not even of what is his: the answer goes where others may see it.
    pub open: bool,
    /// With `open`: the brain's owner hears of it all the same.
    pub but_the_owner: bool,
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
    /// The same caller, who wants to hear of nothing that is marked private.
    pub fn open(self) -> Self {
        Self { open: true, ..self }
    }
    /// The same caller, who wants to hear of these sources alone. It opens none that he couldn't read before.
    pub fn only(mut self, these: &BTreeSet<String>) -> Self {
        // Whoever reads nothing would be somebody with a list.
        if self.local || self.member.is_some() || self.sources.is_some() {
            let his = self.sources.take();
            let both = |his: BTreeSet<String>| his.intersection(these).cloned().collect();
            self.sources = Some(his.map_or_else(|| these.clone(), both));
        }
        self
    }
}

/// What a caller may read under the members of one moment. Ask for it anew with each question, so that a change counts from the next one on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rights {
    local: bool,
    /// Nothing that is marked private.
    open: bool,
    /// Everybody who gets the answer. A text has to be open to each of them.
    who: Vec<Person>,
    /// Those the credential covers.
    sources: Option<BTreeSet<String>>,
}
impl Rights {
    pub(crate) fn is_local(&self) -> bool {
        self.local && !self.open
    }
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Person {
    /// `None` for a guest, a group, and a credential that belongs to nobody.
    member: Option<String>,
    /// Those the owner has named for him.
    sources: Option<BTreeSet<String>>,
}

/// Members, sources and settings at one moment. Small, and always in memory.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Access {
    pub members: BTreeMap<String, Member>,
    pub sources: Vec<Source>,
    pub settings: Settings,
}

impl Access {
    /// `None` for a caller that reads nothing: a member that is disabled or unknown, one that speaks for such a member, or nobody in particular.
    pub fn rights(&self, caller: &Caller) -> Option<Rights> {
        if caller.local {
            return Some(Rights {
                local: true,
                open: caller.open && !caller.but_the_owner,
                sources: caller.sources.clone(),
                ..Rights::default()
            });
        }
        if caller.member.is_none() && caller.sources.is_none() {
            return None;
        }
        let person = |id: &str| {
            let m = self.members.get(id).filter(|m| !m.disabled)?;
            Some(Person {
                member: Some(id.into()),
                sources: m.sources.clone(),
            })
        };
        let mut who = Vec::new();
        if let Some(id) = &caller.member {
            who.push(person(id)?);
        } else if caller.acting_for.is_none() {
            who.push(Person {
                member: None,
                sources: caller.sources.clone(),
            });
        }
        for p in caller.acting_for.iter().flatten() {
            who.push(match p.split_once(':') {
                Some(("member", id)) => person(id)?,
                Some(("group", _)) => Person::default(),
                _ if p == "guest" => Person::default(),
                _ => return None,
            });
        }
        if caller.acting_for.as_ref().is_some_and(Vec::is_empty) {
            return None;
        }
        let mut rights = Rights {
            local: false,
            open: caller.open,
            who,
            sources: caller.sources.clone(),
        };
        rights.open &= !(caller.but_the_owner && self.is_for_the_owner(&rights));
        Some(rights)
    }

    /// Whether a caller with these rights reads the pages of this source that aren't private.
    pub fn reads(&self, r: &Rights, source: &str) -> bool {
        self.may_read(r, source, false)
    }
    /// Also those that are.
    pub fn reads_private(&self, r: &Rights, source: &str) -> bool {
        self.may_read(r, source, true)
    }
    pub(crate) fn may_read(&self, r: &Rights, source: &str, private: bool) -> bool {
        // For the owner, a source that one person reads is private too. A member's own one is what he works with.
        let closed = || private || self.is_for_the_owner(r) && self.read_by_one(source).is_some();
        !(r.open && closed())
            && r.sources.as_ref().is_none_or(|s| s.contains(source))
            && (r.local
                || r.who.iter().all(|p| self.covers(p, source))
                    && (!private && self.private_to(source).is_none()
                        || r.who.iter().all(|p| self.owns(p, source))))
    }
    /// Only the brain's owner gets the answer.
    pub(crate) fn is_for_the_owner(&self, r: &Rights) -> bool {
        r.local || !r.who.is_empty() && r.who.iter().all(|p| self.is_owner(p))
    }
    /// Whose the private pages and facts in this source are: the members' the source belongs to, or else the brain owner's. Nobody else reads them, so a
    /// host refuses to save one for anybody who isn't among these. The store doesn't know who saves.
    pub fn owners_of(&self, source: &str) -> &[String] {
        match self.bound_to(source) {
            [] if self.settings.owner.is_empty() => &[],
            [] => std::slice::from_ref(&self.settings.owner),
            members => members,
        }
    }
    /// Whether it belongs to no member and is shared with none.
    pub fn is_everybodys(&self, source: &str) -> bool {
        self.bound_to(source).is_empty() && self.readers_of(source).is_empty()
    }
    /// Those it is shared with. They read and write what isn't private there.
    pub fn readers_of(&self, source: &str) -> &[String] {
        match self.source(source) {
            Some(s) if s.private_to.is_empty() => &s.readers,
            _ => &[],
        }
    }
    /// Whether everything that is saved there has to be marked private.
    pub fn is_all_private(&self, source: &str) -> bool {
        self.source(source).is_some_and(|s| s.all_private)
    }
    /// Whether anybody besides its owner has a name in this brain.
    pub fn is_shared(&self) -> bool {
        let owner = &self.settings.owner;
        self.members.values().any(|m| !m.disabled && m.id != *owner)
    }
    pub fn is_archived(&self, source: &str) -> bool {
        self.source(source).is_some_and(|s| s.archived)
    }
    fn owns(&self, p: &Person, source: &str) -> bool {
        let id = p.member.as_ref();
        id.is_some_and(|id| self.owners_of(source).contains(id))
    }
    /// Whether he reads this source. Without a list of his own, that's all but the brain owner's alone and those that belong to somebody else.
    fn covers(&self, p: &Person, source: &str) -> bool {
        let Some(s) = self.source(source) else {
            return false;
        };
        let named = p.sources.as_ref().map(|s| s.contains(source));
        let owner_only = s.owner_only && s.private_to.is_empty();
        named != Some(false)
            && (self.is_owner(p)
                || !owner_only
                    && (named == Some(true)
                        || self.is_everybodys(source)
                        || self.owns(p, source)
                        || (p.member.as_ref())
                            .is_some_and(|id| self.readers_of(source).contains(id))))
    }
    fn is_owner(&self, p: &Person) -> bool {
        p.member.as_ref() == Some(&self.settings.owner)
    }
    fn bound_to(&self, source: &str) -> &[String] {
        match self.private_to(source) {
            Some(who) => std::slice::from_ref(who),
            None => self.source(source).map_or(&[], |s| &s.owners),
        }
    }
    /// The one person a private source is for.
    pub fn private_to(&self, source: &str) -> Option<&String> {
        let who = &self.source(source)?.private_to;
        match &**who {
            "" => None,
            "owner" => Some(&self.settings.owner),
            _ => Some(who),
        }
    }
    /// The one person who reads this source, whether it's private or for the brain's owner only. Nothing in it needs a mark to be closed to others.
    pub fn read_by_one(&self, source: &str) -> Option<&String> {
        let owner_only = self.source(source).is_some_and(|s| s.owner_only);
        self.private_to(source)
            .or(owner_only.then_some(&self.settings.owner))
    }
    /// Whether it's for one person alone.
    pub(crate) fn is_private(&self, source: &str) -> bool {
        self.private_to(source).is_some()
    }
    fn source(&self, id: &str) -> Option<&Source> {
        self.sources.iter().find(|s| s.id == id)
    }
}
