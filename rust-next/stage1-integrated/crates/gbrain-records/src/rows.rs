//! What the store holds. Every record is one row, encrypted with its owner's key.

use serde::{Deserialize, Serialize, de::DeserializeOwned};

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

fn blank<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

// Who may read a page is in its `frontmatter`: `visibility`, `readable_by`, what it was made from. `owner_only` marks a page made from a source
// that only the owner reads, and saving the page again doesn't change it.
// Owned by a page: the owner number is the page's number, and purging the page erases all of them.
rows! {
    1 Page { source: String, slug: String, kind: String, title: String, frontmatter: serde_json::Value, content_hash: String, revision: String,
             trust: String, owner_only: bool, other_names: Vec<OtherName>, deleted_at: Option<String>, updated_lsn: u64, text_lsn: u64, versions: u64 }
    2 Body { truth: String, timeline: String }
    3 Chunk { text: String, source: String }
    4 Version { revision: String, title: String, kind: String, frontmatter: serde_json::Value, content_hash: String, at: String, reason: String, truth: String, timeline: String,
                /// The pages it was made from: under a name, or by a link.
                made_from: Vec<(Option<[u8; 16]>, u64)> }
    5 Link { to: u64, kind: String, context: String, source: String, form: String, origin: u64, created_at: String }
    6 TimelineEntry { date: String, source: String, summary: String, detail: String, created_at: String }
    7 Take { claim: String, kind: String, holder: String, #[serde(serialize_with = "finite")] weight: f32, active: bool, created_at: String }
    8 Alias { text: String, origin: String, case_sensitive: bool }
    9 Identity { entity: String, #[serde(serialize_with = "finite")] confidence: f64, established_by: String, canonical: bool }
}

// Each owns itself, so it can be erased alone.
rows! {
    20 Fact { source: String, page: u64, about: u64, subject: String, text: String, kind: String, visibility: String, #[serde(serialize_with = "finite")] confidence: f32, trust: String, written_by: String,
              valid_from: String, valid_until: String, superseded_by: u64, created_at: String }
    22 Gate { page: u64, target: String, hash: String, verdict: String, status: String, payload: serde_json::Value }
}

// One per save, in the order of the saves, under the key of the page or fact it wrote. Dropped once `answers_kept` newer changes exist.
rows! {
    40 Request { payload_sha256: String, result: serde_json::Value }
}

// Who may read what. Owned by the store itself.
rows! {
    30 Member { id: String, email: String, groups: Vec<String>, disabled: bool, labelled_only: bool, audience: bool }
    31 Rule { id: String, source: String, prefix: String, readable_by: Vec<String>, raw_only: bool }
    32 Source { id: String, owner_only: bool, closed: Vec<String> }
    33 Settings { owner: String, owner_reads_restricted: bool, members_read_lineage: bool, private_pages_open: bool, ignore_aliases: bool }
    // Where a copy of the keys is kept, and how many purges it is known to have followed.
    34 KeyCopy { path: String, purges: u64 }
    // Who could read a purged page, under its number, while a page made from it is there.
    35 Left { labels: Option<crate::access::Labels> }
}

/// A name a page can also be found under: one it had before it was moved, or one given to it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct OtherName {
    pub slug: String,
    pub moved: bool,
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

/// Every change the store accepts, logged as one WAL record and applied as one transaction.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Change {
    /// A change asked for by a caller. Without this it is the brain's own, or the owner's at the brain's machine.
    By {
        caller: crate::access::Caller,
        change: Box<Change>,
    },
    /// Creates the page, or replaces its text, links and entries. The replaced text becomes a version.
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
        fields: serde_json::Map<String, serde_json::Value>,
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
    /// Undoes a delete, if no other page has taken the name since.
    RestorePage {
        page: u64,
    },
    PurgePage {
        page: u64,
    },
    PutFact {
        fact: Fact,
        page: Option<String>,
        about: Option<String>,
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
    PutRule(Rule),
    DropRule {
        source: String,
        id: String,
    },
    PutSource(Source),
    PutSettings(Settings),
}

impl Change {
    pub fn is_purge(&self) -> bool {
        match self {
            Self::By { change, .. } => change.is_purge(),
            c => matches!(c, Self::PurgePage { .. } | Self::PurgeFact { .. }),
        }
    }
}

impl Link {
    /// Names a page that a synthesized page was made from.
    pub fn is_input(&self) -> bool {
        self.source == "concept-provenance" && self.kind == "synthesized_from"
    }
}
