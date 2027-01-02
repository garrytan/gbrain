//! What the store holds, and every change it accepts.

use crate::made_from::is_for_owner_unsaid;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::collections::BTreeSet;

pub trait Row: Serialize + DeserializeOwned {
    const KIND: u8;
}

macro_rules! rows {
    ($($kind:literal $name:ident { $($(#[$how:meta])* $field:ident: $ty:ty),* $(,)? })*) => {$(
        #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
        #[serde(default)]
        pub struct $name { $($(#[$how])* #[serde(skip_serializing_if = "blank")] pub $field: $ty),* }
        impl Row for $name { const KIND: u8 = $kind; }
    )*};
}

pub(crate) trait Kept: Row {
    fn kept(&mut self) -> &mut Value;
    fn taken_from(&mut self) -> Option<&mut Vec<Origin>> {
        None
    }
}
macro_rules! kept {
    ($($name:ty)*; $($taken:ty)*) => {
        $( impl Kept for $name { fn kept(&mut self) -> &mut Value { &mut self.kept } } )*
        $( impl Kept for $taken {
            fn kept(&mut self) -> &mut Value { &mut self.kept }
            fn taken_from(&mut self) -> Option<&mut Vec<Origin>> { Some(&mut self.taken_from) }
        } )*
    };
}
kept!(Link Version Chunk; Page TimelineEntry Take Fact);

fn blank<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

// `frontmatter` says two things to the store: `visibility: private` that
// it's for whoever owns it alone, and `quarantine` that it's junk.
//
// `taken_from` is for the brain's own jobs: every page whose words they read to write this page, fact, entry or take, also through another fact, link,
// entry or take. The purge of one of those takes this away too: a page is deleted and gets `words_purged`, and then nothing brings it back. A person's
// page leaves it out, whatever it says about where it is from. An answer names only those that its caller may read, so a host that saves a row again takes
// this from the store and not from an answer.
//
// `waits` is the number of the page's newest save, until Git has it. For a private page that's for good, because Git never gets it. A page that is 0 is as Git has
// it. `to_slug` is the name a link points at while there is no page of that name, and then `to` is 0.
//
// `opened` is the number of the save that opened it, until Git has that. Git's file still says that it's private.
//
// The `open` of a text is its truth and timeline without the lines that are only for whoever owns the page, if it has any. A fact that the store
// keeps private is one of them, whatever the file calls it.
//
// `path` is the file the page is from, in a brain that follows Git.
//
// `created_at` and `updated_at` are when a page and what it says were first and last saved. In a store that was made again they are the times of the first
// and last commit that touched its file, never the time of that. Empty: nobody knows.
//
// `kept` is what the store has no field for. Nobody but the brain's owner gets it, because the store doesn't know what it is. A save that leaves it out keeps what was there.
//
// `stays`: the row came with a copy from another database, and the page's file doesn't say it. So no save of the file takes it away.
//
// Owned by a page: the owner number is the page's number, and purging the page removes all of them.
rows! {
    1 Page { source: String, slug: String, kind: String, title: String, #[serde(deserialize_with = "exact")] frontmatter: Value, content_hash: String, revision: String,
             trust: String, other_names: Vec<OtherName>, deleted_at: Option<String>, updated_lsn: u64, text_lsn: u64, versions: u64,
             taken_from: Vec<Origin>, words_purged: bool, waits: u64, opened: u64, path: String, created_at: String, updated_at: String, kept: Value }
    2 Body { truth: String, timeline: String, open: Option<(String, String)> }
    3 Chunk { text: String, source: String, kept: Value }
    4 Version { revision: String, title: String, kind: String, #[serde(deserialize_with = "exact")] frontmatter: Value, content_hash: String, at: String, reason: String,
                truth: String, timeline: String, open: Option<(String, String)>, kept: Value }
    5 Link { to: u64, kind: String, context: String, source: String, form: String, created_at: String, past: bool, start: String, end: String,
             stated_on: String, origin: u64, to_slug: String, stays: bool, kept: Value }
    6 TimelineEntry { date: String, source: String, summary: String, detail: String, created_at: String,
                      event: String, taken_from: Vec<Origin>, event_page: u64, stays: bool, kept: Value }
    7 Take { claim: String, kind: String, holder: String, #[serde(serialize_with = "finite")] weight: f32, active: bool, created_at: String,
             since: String, until: String, replaced_by: u64, taken_from: Vec<Origin>, stays: bool, kept: Value }
}

// Each owns itself, so it can be removed alone. `on` is the name of the page a fact is written on, and `page` its number. `subject` is what it is about,
// `about_name` the name of that page if `subject` isn't it, and `about` its number. A number is 0 until there is such a page. It's private unless `visibility` is `world`.
// `in_file`: the page's file has it, or the host is about to write it there, so it goes when the file no longer does.
rows! {
    20 Fact { source: String, page: u64, about: u64, about_name: String, subject: String, text: String, kind: String, visibility: String,
              #[serde(serialize_with = "finite")] confidence: f32, trust: String, written_by: String, valid_from: String, valid_until: String,
              superseded_by: u64, created_at: String, on: String, taken_from: Vec<Origin>, expired_at: String, updated_lsn: u64,
              in_file: bool, kept: Value }
}

// One for each save that came with a request id. Dropped once `answers_kept` newer changes exist.
rows! {
    40 Request { payload: String, result: Value }
}

// `Before` is for a file that saves went to lately. An editor may still have one of its older texts open.
//
// `Unread` is a file that isn't a page and should be: it can't be read, or another file has its name. `partly`: it's a page, without some lines.
//
// `Withdrawal` is one of the files that say what nobody should see again.
//
// `OtherNames` are those of a page that isn't there yet, in a store that was made again.
//
// `PrivateTexts` is what the private pages of this name have said, as keyed hashes of lines, so that none of it is open when somebody puts it back without
// its mark. `next`: the page that gets the name next is private whatever it says.
//
// Who is in, and that the brain is still being built. Owned by the store itself. `email` and `groups` are for the host and for models, which know from them who the people are.
// One who was removed stays, `disabled`. `sources` are those a member may read. Without it, that's every one that isn't `owner_only` and
// belongs to nobody else. A source without a row is nobody's: only the command line reads it. With `private_to`, a member's id or `owner` for the brain's owner, everything in the
// source counts as marked private and is for that person alone, whatever `owners` and `owner_only` say. What is read from its files is trusted no more than `trust` says, if it says anything. Pages of an `archived` source are in no list for search, whoever asks. `owners` are the members a source belongs to, and they read what is private in it. `readers` are those it is shared with, in shipped GBrain's `access_member_sources`: nobody else reads it, and what is private in it is for the brain's owner. In one that is `all_private`, whatever is saved gets the private mark. A copied one has the folder rules it came with in `kept`, and what they cover is private too.
rows! {
    30 Member { id: String, email: String, groups: Vec<String>, disabled: bool, sources: Option<BTreeSet<String>>, kept: Value }
    32 Source { id: String, owner_only: bool, owners: Vec<String>, readers: Vec<String>, archived: bool, private_to: String, all_private: bool, trust: String, kept: Value }
    33 Settings { owner: String }
    34 Loading {}
    35 FollowedTo { source: String, commit: String }
    36 Unread { source: String, path: String, slug: String, partly: bool, why: String }
    37 Before { source: String, path: String, texts: Vec<Older> }
    38 Withdrawal { source: String, visibility: String, subject: String, fingerprint: String, withdrawn_on: String }
    39 OtherNames { source: String, slug: String, names: Vec<OtherName> }
    40 PrivateTexts { source: String, slug: String, next: bool, count: u32, lines: Vec<PrivateLine> }
}

/// Which of the texts had it: from this one on, and before that one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateLine {
    pub line: u64,
    pub from: u32,
    pub to: u32,
}

/// What a file said in Git before a save went there: the text's id, and when that was.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Older {
    pub id: String,
    pub at: String,
}

/// A name a page can also be found under: one it had before it was moved, or one given to it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct OtherName {
    pub slug: String,
    pub moved: bool,
}

/// A page something was made from, by its source and name. A fact that `stays` was only read there: it's hidden while that page is deleted, and is there
/// again once it's purged.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Origin {
    pub source: String,
    pub slug: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stays: bool,
}

/// A whole number that a reader with 53 bits would round is the text of its digits, as a page's file says it too.
pub fn long_as_text(v: &mut Value) {
    const EXACT: u64 = (1 << 53) - 1;
    match v {
        Value::Number(n) if n.is_u64() || n.is_i64() => {
            if n.as_i64().is_none_or(|n| n.unsigned_abs() > EXACT) {
                *v = n.to_string().into();
            }
        }
        Value::Array(all) => all.iter_mut().for_each(long_as_text),
        Value::Object(all) => all.values_mut().for_each(long_as_text),
        _ => {}
    }
}
fn exact<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Value, D::Error> {
    let mut v = Value::deserialize(d)?;
    long_as_text(&mut v);
    Ok(v)
}

/// JSON has no infinity, so one would be saved as something that can't be read back.
fn finite<T: Copy + Into<f64> + Serialize, S: serde::Serializer>(
    v: &T,
    s: S,
) -> std::result::Result<S::Ok, S::Error> {
    if (*v).into().is_finite() {
        v.serialize(s)
    } else {
        Err(serde::ser::Error::custom("not a finite number"))
    }
}

/// Every change the store accepts. One is one record in the log and one transaction, wholly there or not at all.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Change {
    /// Whole files, in a brain that follows Git. The only way to change a page there.
    Save(Saving),
    /// A change that comes from another copy of the notes. It is refused if it would bring back a text that was purged.
    Import(Box<Change>),
    /// Creates the page, or replaces its text, links and entries. The replaced text becomes a version. A private
    /// page stays private.
    PutPage {
        page: Page,
        body: Body,
        chunks: Vec<Chunk>,
        links: Vec<(String, Link)>,
        entries: Vec<TimelineEntry>,
        expected_revision: Option<String>,
        at: String,
    },
    Rename {
        source: String,
        from: String,
        to: String,
    },
    /// Sets frontmatter fields, or removes those given as null. Makes no version.
    SetFields {
        source: String,
        slug: String,
        fields: serde_json::Map<String, Value>,
    },
    AddAlias {
        source: String,
        slug: String,
        alias: String,
    },
    DeletePage {
        source: String,
        slug: String,
        at: String,
    },
    /// Makes a private page or fact one that everybody who is in may read. Nothing else does: a save can only set the mark. It's for whoever
    /// owns it, which the store can't check here: that's anybody who reads it while it's private.
    LiftPrivate {
        number: u64,
    },
    /// Undoes a delete, if no other page has taken the name since. A page with words of a purged one stays deleted. Written again, it's a new page.
    RestorePage {
        page: u64,
    },
    PurgePage {
        page: u64,
    },
    /// Sets all takes of a page.
    PutTakes {
        source: String,
        slug: String,
        takes: Vec<Take>,
    },
    /// `page` is the page it is written on, `about` the page or the bare name it is about.
    PutFact {
        fact: Fact,
        page: Option<String>,
        about: Option<String>,
    },
    /// Saves a fact and ends the ones it replaces, together or not at all.
    ReplaceFact {
        fact: Fact,
        page: Option<String>,
        about: Option<String>,
        replaces: Vec<u64>,
        at: String,
    },
    /// The fact is no longer believed, and nothing replaced it. It stays readable as history.
    EndFact {
        fact: u64,
        at: String,
    },
    WithdrawFact {
        source: String,
        subject: String,
        text: String,
    },
    PurgeFact {
        source: String,
        subject: String,
        text: String,
    },
    PutMember(Member),
    /// `private_to` stays if this leaves it out, and it can't name somebody else.
    PutSource(Source),
    /// Takes `private_to` off a source. Every page and fact there that isn't marked private itself can then be read by whoever reads the source.
    OpenPrivateSource {
        source: String,
    },
    PutSettings(Settings),
}

/// Files that go to Git. Their pages are here at once.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Saving {
    pub source: String,
    /// Without files, nothing goes to Git.
    pub save: gbrain_git::Save,
    /// Files whose pages may be read by everybody who is in from now on. Whoever owns them says so. Otherwise a private page stays private. Earlier
    /// saves of these files that wait are forgotten, so nothing they said goes to Git.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub opens: Vec<String>,
    /// Files whose pages are private with this save, or were when it deleted them. It stays out of Git then.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub private: Vec<String>,
    /// Files whose pages stay out of Git although everybody who is in may read them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub beside: Vec<String>,
    /// Git has it already, and somebody put back what was there before. It only waits for somebody to settle it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undone: bool,
    /// Its files were deleted and are back as they were.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub restores: bool,
    /// For whoever asks with this save's number again.
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub answer: Value,
    /// Files whose text goes from here for good. `save` takes them out of Git.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub purges: Vec<String>,
    /// Hashes of what those said before they were deleted, from `Reader::prints`. The store may not know it any more.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub purged: Vec<Vec<u8>>,
    /// The source and the file its page was in until now. The page keeps its number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<(String, String)>,
    /// The save that brought the page of `opens` into another source. It goes to Git before this one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub after: String,
    /// Files that private saves have taken away and that are another page in Git by now, each with the last of those saves. They say nothing about it any
    /// more.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frees: Vec<(String, String)>,
    /// The save that the files in `private` and `beside` were part of until now. It goes on without them, and no other save changes.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub apart_from: String,
    /// Facts of a copied brain that no file has. Without them, nothing here says that they end with this save.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loose: Option<Loose>,
}
/// Facts that only the store of a copy has, and what this save does to them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Loose {
    pub facts: Vec<u64>,
    /// The row that takes their place. Without one they are forgotten.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<NewRow>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NewRow {
    /// The file it's in, and its number there.
    pub path: String,
    pub row: u64,
    /// An earlier row that says the same, or 0. The two are one fact.
    #[serde(default)]
    pub same: u64,
}

impl Change {
    /// What is asked for, wherever it comes from.
    pub fn plain(&self) -> &Self {
        match self {
            Self::Import(change) => change.plain(),
            c => c,
        }
    }
    pub fn is_purge(&self) -> bool {
        match self.plain() {
            Self::Save(s) => !s.purges.is_empty(),
            c => matches!(c, Self::PurgePage { .. } | Self::PurgeFact { .. }),
        }
    }
}

impl Page {
    pub fn is_private(&self) -> bool {
        self.frontmatter["visibility"] == "private"
    }
}
/// It can be private by itself, also if the page is open today.
impl Body {
    /// Whether its owner reads the same.
    pub(crate) fn says(&self, other: &Self) -> bool {
        (&self.truth, &self.timeline) == (&other.truth, &other.timeline)
    }
}
/// The `reason` of a version whose page was deleted: the next text can be another page's under the same name.
pub(crate) const DELETED: &str = "deleted";
impl Version {
    pub fn was_deleted(&self) -> bool {
        self.reason == DELETED
    }
    pub fn is_private(&self) -> bool {
        self.frontmatter["visibility"] == "private" || is_for_owner_unsaid(&self.kind, &self.frontmatter)
    }
}
impl Fact {
    pub fn is_private(&self) -> bool {
        self.visibility != "world"
    }
    /// Whether its row in the page's file, or in the database it was copied from, was struck out because somebody asked to forget it.
    pub(crate) fn says_forgotten(&self) -> bool {
        let says = |kept: &Value| kept["context"].as_str().is_some_and(|c| c.starts_with("forgotten:"));
        let copied = self.kept["postgres"].as_str().and_then(|row| serde_json::from_str(row).ok());
        says(&self.kept) || copied.is_some_and(|row| says(&row))
    }
}
