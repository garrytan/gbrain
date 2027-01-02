//! Who asks, for what, and whether he may. Every command comes through here, and every save is written here.

use crate::facts::{as_the_store, shown_to_others};
use crate::host::{Check, Host};
use crate::page::{Edit, Section, is_open, revision};
use crate::{Result, refuse};
use gbrain_git::{Base, File, Save};
use gbrain_records::access::{Access, Caller, Rights};
use gbrain_records::beside::Held;
use gbrain_records::rows::{Body, Loose, Page, Source};
use gbrain_sources::{Known, Newest, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::time::UNIX_EPOCH;
use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// How often a command starts over because somebody changed the page meanwhile.
const TRIES: usize = 50;
const SLUG_MOST: usize = 255;
const REASON_MOST: usize = 500;

/// What the program in front of the engine knows of the key that he uses. None of it comes from his request.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Key {
    name: Option<String>,
    source: Option<String>,
    read_only: bool,
    program: Option<String>,
}

/// Answers what came in over the engine's socket.
pub fn answer(host: Host, caller: Caller, key: Key, name: &str, params: &Value) -> Value {
    let Key {
        name: called,
        source,
        read_only,
        program,
    } = key;
    let who = Who {
        caller,
        source,
        read_only,
        key: called,
        program,
        now: UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs()),
    };
    match run(host, &who, name, params) {
        Ok(answer) => json!({ "answer": answer }),
        Err(why) => json!({ "refused": why.to_json() }),
    }
}

/// Who asks, as the program in front of the engine has verified it.
#[derive(Clone, Debug, Default)]
pub struct Who {
    pub caller: Caller,
    /// The source his key writes to.
    pub source: Option<String>,
    pub read_only: bool,
    /// What the owner called the key.
    pub key: Option<String>,
    /// The program he uses, if it says so.
    pub program: Option<String>,
    /// Seconds since 1970.
    pub now: u64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Params {
    pub slug: Option<String>,
    pub source_id: Option<String>,
    pub request_id: Option<String>,
    pub reason: Option<String>,
    pub content: Option<String>,
    pub expected_revision: Option<String>,
    pub force: bool,
    pub allow_empty: bool,
    pub allow_shrink: bool,
    pub edits: Option<Vec<Edit>>,
    pub section: Option<Section>,
    pub purge: bool,
    /// The other source that a page goes to.
    pub to: Option<String>,
    pub open: bool,
    pub preview: bool,
    pub include_content: bool,
    pub include_deleted: bool,
    pub lines: Option<Lines>,
    pub around_chunk_id: Option<u64>,
    pub fact: Option<String>,
    pub provenance: Option<String>,
    pub entity: Option<String>,
    pub kind: Option<String>,
    pub ttl: Option<String>,
    pub valid_from: Option<String>,
    pub share: Option<bool>,
    pub visibility: Option<String>,
    pub content_origin: Option<String>,
    pub replaces: Option<Value>,
    pub asked_as: Option<String>,
    pub date: Option<String>,
    pub summary: Option<String>,
    pub detail: Option<String>,
    /// From whom or what an entry in a timeline is, and never a source of the brain.
    pub source: Option<String>,
    pub fact_id: Option<Value>,
    pub id: Option<Value>,
    /// The save that waits to be merged and that this one gives up.
    #[serde(skip)]
    pub settles: Option<String>,
}
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Lines {
    pub from: usize,
    pub count: usize,
}

type Run = fn(&Ask) -> Result<Value>;
/// Each command with the parameters it takes.
const COMMANDS: [(&str, &[&str], Run); 15] = [
    (
        "get_page",
        &[
            "slug",
            "source_id",
            "include_content",
            "include_deleted",
            "lines",
            "around_chunk_id",
        ],
        |a| a.get_page(),
    ),
    (
        "put_page",
        &[
            "slug",
            "content",
            "expected_revision",
            "force",
            "allow_empty",
            "allow_shrink",
            "source_id",
            "request_id",
            "reason",
        ],
        |a| a.put_page(),
    ),
    // For a text that has the time in it: `asked_as` says what was asked, so that the same call is known again.
    (
        "capture",
        &[
            "slug",
            "content",
            "asked_as",
            "expected_revision",
            "force",
            "source_id",
            "request_id",
            "reason",
        ],
        |a| a.put_page(),
    ),
    (
        "edit_page",
        &[
            "slug",
            "expected_revision",
            "edits",
            "section",
            "source_id",
            "request_id",
            "reason",
        ],
        |a| a.edit_page(),
    ),
    (
        "delete_page",
        &[
            "slug",
            "expected_revision",
            "force",
            "source_id",
            "request_id",
            "reason",
            "purge",
        ],
        |a| a.delete_page(),
    ),
    (
        "restore_page",
        &["slug", "source_id", "request_id", "reason"],
        |a| a.restore_page(),
    ),
    (
        "move_page",
        &[
            "slug",
            "source_id",
            "to",
            "open",
            "preview",
            "expected_revision",
            "request_id",
            "reason",
        ],
        |a| a.move_page(),
    ),
    (
        "remember",
        &[
            "fact",
            "provenance",
            "entity",
            "kind",
            "ttl",
            "valid_from",
            "share",
            "visibility",
            "content_origin",
            "replaces",
            "source_id",
            "request_id",
        ],
        |a| a.remember(),
    ),
    (
        "add_timeline_entry",
        &[
            "slug",
            "date",
            "summary",
            "detail",
            "source",
            "expected_revision",
            "source_id",
            "request_id",
            "reason",
        ],
        |a| a.add_timeline_entry(),
    ),
    ("fact", &["fact_id"], |a| a.where_a_fact_is()),
    (
        "forget",
        &["fact_id", "id", "source_id", "reason", "request_id"],
        |a| a.forget(),
    ),
    ("whoami", &[], |a| a.whoami()),
    ("get_write_request", &["request_id"], |a| {
        a.get_write_request()
    }),
    ("list_write_conflicts", &["source_id"], |a| {
        a.list_write_conflicts()
    }),
    ("cancel_write_request", &["request_id", "reason"], |a| {
        a.cancel_write_request()
    }),
];

/// Answers a command, or says why it did nothing.
pub fn run(host: Host, who: &Who, name: &str, params: &Value) -> Result<Value> {
    let Some((name, takes, run)) = COMMANDS.iter().find(|c| c.0 == name) else {
        return refuse(
            "engine_capability_missing",
            format!("This engine has no command {name}."),
            "Use one of the tools it lists.",
        );
    };
    // Whom a source belongs to is asked only of the one who saves.
    if who.caller.acting_for.is_some() {
        return refuse(
            "permission_denied",
            format!(
                "{name} works for one person, and this connection speaks for others. Nothing was done."
            ),
            "Search with query, which answers for all of them.",
        );
    }
    let mut given = params.as_object().cloned().unwrap_or_default();
    given.retain(|_, v| !v.is_null());
    if let Some(other) = given.keys().find(|k| !takes.contains(&k.as_str())) {
        return refuse(
            "invalid_params",
            format!("{name} doesn't take {other}. Nothing was done."),
            format!("It takes {}.", takes.join(", ")),
        );
    }
    let asked = Value::Object(given);
    let p = Params::deserialize(&asked).or_else(|e| {
        refuse(
            "invalid_params",
            format!("{name}: {e}."),
            "Correct that parameter.",
        )
    })?;
    let ask = Ask {
        host,
        who,
        name,
        p,
        asked,
    };
    ask.rights()?;
    run(&ask)
}

pub(crate) struct Ask<'a> {
    pub host: Host<'a>,
    pub who: &'a Who,
    pub name: &'static str,
    pub p: Params,
    asked: Value,
}

/// A page as the caller may see it.
pub(crate) struct Shown {
    pub source: String,
    pub number: u64,
    pub page: Page,
    pub path: String,
    /// The whole file, with what is hidden from him.
    pub file: String,
    /// The file as he may read it. Every revision he gets is of this: one of the whole file would let him test guesses at the rest.
    pub seen: String,
    pub newest: Newest,
}
impl Shown {
    /// What the store knows, and what the file says that it may not have been able to read.
    pub fn is_private(&self) -> bool {
        self.page.is_private() || !self.path.is_empty() && !is_open(&self.file)
    }
}

/// The finished files of a save, and what the caller is told once it's confirmed.
pub(crate) struct Plan {
    pub source: String,
    /// None if there is nothing to change. It's still written down that he asked, so that the same request does nothing later either.
    pub files: Vec<File>,
    /// It holds something that only an owner of the source can read.
    pub is_private: bool,
    /// Facts of a copy that no file has, and what becomes of them.
    pub loose: Option<Loose>,
    pub answer: Value,
}

/// The id of what a save changed on pages that Git doesn't get, if it changed others too.
pub(crate) fn half_of(id: &str) -> String {
    format!("{id}:private")
}
pub(crate) fn notice(code: &str, why: &str) -> Value {
    json!({ "code": code, "kind": "info", "why": why, "contract_version": 1 })
}
pub(crate) fn hash(parts: &[&str]) -> String {
    let mut all = Sha256::new();
    for p in parts {
        all.update((p.len() as u64).to_le_bytes());
        all.update(p);
    }
    all.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn text_of(newest: &Newest) -> Result<Option<String>> {
    let bytes = newest.bytes.clone();
    let text = bytes.map(String::from_utf8).transpose();
    let text = text.map(|t| t.map(|t| as_the_store(&t).into_owned()));
    text.or_else(|_| {
        refuse(
            "invalid_params",
            "The page's file isn't UTF-8 text. Nothing was changed.",
            "Correct the file in its folder.",
        )
    })
}

impl Ask<'_> {
    /// Who the brain takes him for, where he saves if he names no source, and what he reads.
    fn whoami(&self) -> Result<Value> {
        let access = self.access();
        let rights = self.rights()?;
        let member = self.who.caller.member.as_ref();
        let owner = &access.settings.owner;
        let mut all: BTreeSet<String> = access.sources.iter().map(|s| s.id.clone()).collect();
        if self.who.caller.local {
            // One that nothing was ever set for has no row.
            all.extend(self.host.sources());
        }
        let reads = |s: &&String| !access.is_archived(s) && access.reads(&rights, s);
        let reads: Vec<&String> = all.iter().filter(reads).collect();
        let owns: Vec<&String> = all.iter().filter(|s| self.owns(&access, s)).collect();
        let writes = self.usual(&access);
        Ok(json!({
            "member": member,
            "is_owner": self.who.caller.local || member == Some(owner),
            "shared": access.is_shared(),
            "own_source": self.own_target().ok().flatten(),
            "owns": owns,
            "write_source": writes.filter(|s| self.may_write(&access, s).is_ok()),
            "read_sources": reads,
        }))
    }
    pub fn need<'p>(&self, name: &str, value: Option<&'p String>) -> Result<&'p str> {
        match value.map(|v| v.trim()).filter(|v| !v.is_empty()) {
            Some(_) => Ok(value.map_or("", String::as_str)),
            None => refuse(
                "invalid_params",
                format!("{} needs {name}.", self.name),
                format!("Pass {name} as text."),
            ),
        }
    }

    pub fn access(&self) -> std::sync::Arc<Access> {
        self.host.store().newest().access.clone()
    }
    fn rights_in(&self, access: &Access) -> Result<Rights> {
        access.rights(&self.who.caller).map_or_else(
            || {
                refuse(
                    "permission_denied",
                    "The brain knows no member that this connection stands for, or he is disabled.",
                    "Ask the brain's owner for access.",
                )
            },
            Ok,
        )
    }
    fn rights(&self) -> Result<Rights> {
        self.rights_in(&self.access())
    }
    /// Whether he is one of those who read what is private in this source.
    pub fn owns(&self, access: &Access, source: &str) -> bool {
        let member = self.who.caller.member.as_ref();
        self.who.caller.local || member.is_some_and(|m| access.owners_of(source).contains(m))
    }
    /// Whether he may read what isn't private in it.
    pub fn reads(&self, source: &str) -> bool {
        let access = self.access();
        self.who.caller.local
            || access
                .rights(&self.who.caller)
                .is_some_and(|r| access.reads(&r, source))
    }
    /// A file of this source as he may read it.
    pub fn seen(&self, source: &str, file: &str) -> String {
        if self.owns(&self.access(), source) {
            file.into()
        } else {
            shown_to_others(file)
        }
    }
    /// The same, without what a facts table that can't be read has in it.
    pub fn unsaid<T>(&self, source: &str, done: Result<T>) -> Result<T> {
        done.or_else(|e| {
            if e.code != "invalid_fence" || self.owns(&self.access(), source) {
                return Err(e);
            }
            refuse(
                "invalid_fence",
                "Facts can't be saved on this page now. Nothing was saved.",
                "Ask an owner of its source to look at the page's file.",
            )
        })
    }
    /// The owner's own agent, which he started on the brain's machine without saying for whom. It reads and writes what isn't private. Over the
    /// network everybody has a name.
    pub fn is_unnamed(&self) -> bool {
        !self.who.caller.local && self.who.caller.member.is_none()
    }
    /// He writes to the source of his key and to those that are his. A key never opens a source that its member may not read.
    pub fn may_write(&self, access: &Access, source: &str) -> Result<()> {
        let rights = self.rights_in(access)?;
        if self.who.read_only {
            return refuse(
                "permission_denied",
                "This key can only read. Nothing was saved.",
                "Ask the brain's owner for a key that can write.",
            );
        }
        // Which sources are open to all was looked up when he asked, and one of them may have been given to somebody since.
        let is_his = if self.is_unnamed() {
            access.is_everybodys(source)
        } else {
            self.who.source.as_deref() == Some(source)
                || self.owns(access, source)
                || self.is_shared_with_him(access, source)
        };
        if !self.who.caller.local && !(is_his && access.reads(&rights, source)) {
            return refuse(
                "permission_denied",
                format!("This connection can't save in the source {source}. Nothing was saved."),
                self.where_he_can(access),
            );
        }
        if access.is_archived(source) || !self.host.sources().iter().any(|s| s == source) {
            return refuse(
                "unknown_source",
                format!(
                    "Nothing can be saved in the source {source}: it's archived, or this brain has no checkout of it."
                ),
                self.where_he_can(access),
            );
        }
        Ok(())
    }
    fn is_shared_with_him(&self, access: &Access, source: &str) -> bool {
        let member = self.who.caller.member.as_ref();
        member.is_some_and(|m| access.readers_of(source).contains(m))
    }
    /// Those that belong to him or are shared with him, by name.
    fn his(&self, access: &Access) -> Vec<String> {
        let member = self.who.caller.member.as_ref();
        let is_his = |s: &Source, m| {
            access.private_to(&s.id).map_or_else(
                || s.owners.contains(m) || s.readers.contains(m),
                |of| of == m,
            )
        };
        let named = access
            .sources
            .iter()
            .filter(|s| !s.archived && member.is_some_and(|m| is_his(s, m)));
        let mut his: Vec<String> = named
            .map(|s| s.id.clone())
            .filter(|s| self.host.sources().contains(s))
            .collect();
        his.sort();
        his
    }
    pub fn where_he_can(&self, access: &Access) -> String {
        let mut all = if self.who.caller.local {
            self.host.sources()
        } else {
            self.his(access)
        };
        all.extend(
            self.who
                .source
                .clone()
                .filter(|s| !all.contains(s) && !self.who.caller.local && self.reads(s)),
        );
        if all.is_empty() {
            "Ask the brain's owner for a source to write to.".into()
        } else {
            format!("Pass source_id: {}.", all.join(" or "))
        }
    }
    /// Where he writes if he names no source.
    fn usual(&self, access: &Access) -> Option<String> {
        let one = |mut all: Vec<String>| if all.len() == 1 { all.pop() } else { None };
        let usual = self.who.source.clone();
        if self.who.caller.local || self.is_unnamed() {
            let mut all = self.host.sources();
            // Whoever has no name isn't told by a missing answer that there are more than he can read.
            if !self.who.caller.local {
                let rights = access.rights(&self.who.caller);
                let reads = |s: &str| rights.as_ref().is_some_and(|r| access.reads(r, s));
                all.retain(|s| reads(s) && access.is_everybodys(s) && !access.is_archived(s));
            }
            return usual
                .or_else(|| all.iter().find(|s| *s == "default").cloned())
                .or_else(|| one(all));
        }
        usual.or_else(|| one(self.his(access)))
    }
    pub fn target(&self) -> Result<String> {
        let access = self.access();
        let Some(source) = self.p.source_id.clone().or_else(|| self.usual(&access)) else {
            return refuse(
                "invalid_params",
                "It isn't clear which source this goes to. Nothing was saved.",
                self.where_he_can(&access),
            );
        };
        self.may_write(&access, &source)?;
        Ok(source)
    }
    pub fn has_own(&self) -> bool {
        !self.his(&self.access()).is_empty()
    }
    /// One of his own, or one that he shares with a few, for what he hasn't said may be shared.
    pub fn own_target(&self) -> Result<Option<String>> {
        let access = self.access();
        let usual = self.usual(&access);
        let usual = usual.filter(|s| self.owns(&access, s) || self.is_shared_with_him(&access, s));
        let mut his = self.his(&access);
        let own = usual.or_else(|| if his.len() == 1 { his.pop() } else { None });
        own.map(|s| self.may_write(&access, &s).map(|()| s))
            .transpose()
    }
    /// Everything in the source is one person's, marked or not, and goes into a repository of its own.
    pub fn is_whole_private(&self, source: &str) -> bool {
        self.access().private_to(source).is_some()
    }
    /// Everything that is saved there gets the private mark, and nothing takes it off.
    pub fn is_all_private(&self, source: &str) -> bool {
        self.access().is_all_private(source)
    }
    pub fn stays_closed<T>(&self, source: &str) -> Result<T> {
        refuse(
            "visibility_not_applied",
            format!(
                "Everything in the source {source} is only for the brain's owner, so nothing there can be opened to others. Nothing was saved."
            ),
            "Leave the visibility out, or save it in another source.",
        )
    }
    pub fn is_ruled<T>(&self, slug: &str) -> Result<T> {
        refuse(
            "visibility_not_applied",
            format!(
                "A folder rule covers {slug}, so it's only for the brain's owner and can't be opened. The brain has that rule from the time before it moved to this engine. Nothing was saved."
            ),
            "Leave the visibility out, or save it under a name that no folder rule covers.",
        )
    }
    pub fn visibility(&self, source: &str, is_private: bool) -> &'static str {
        if is_private || self.is_whole_private(source) {
            "private"
        } else {
            "world"
        }
    }
    /// At the terminal anything can be saved as private, also where that is for somebody else.
    pub fn say_who_reads(&self, plan: &mut Plan) {
        let access = self.access();
        let who = access.owners_of(&plan.source);
        let is_his = who.is_empty() || who.contains(&access.settings.owner);
        if !self.who.caller.local || !plan.is_private || is_his {
            return;
        }
        let said = format!("What is private in the source {} is for {}, and also for their agents. No agent of the brain's owner reads it there. To keep it for the owner, save it in a source of the owner's.", plan.source, who.join(" and "));
        let mut all = plan.answer["notices"].as_array().cloned().unwrap_or_default();
        all.push(notice("private_for_others", &said));
        plan.answer["notices"] = all.into();
    }
    /// What he is told if only an owner of the source could read what he saves.
    pub fn check_private(&self, access: &Access, source: &str) -> Result<()> {
        if self.owns(access, source) {
            return Ok(());
        }
        let mut his = self.his(access);
        his.retain(|s| self.owns(access, s));
        let own = if self.is_unnamed() {
            "Start gbrain serve with --stdio-member and the name of the member it works for.".into()
        } else if his.is_empty() {
            "Ask the brain's owner for a source of your own.".into()
        } else {
            format!(
                "Save it in your own source: pass source_id: {}.",
                his.join(" or ")
            )
        };
        refuse(
            "visibility_not_applied",
            format!(
                "Private pages and facts in the source {source} belong to somebody else, so you couldn't read this yourself. Nothing was saved."
            ),
            own,
        )
    }

    pub fn slug(&self) -> Result<String> {
        self.name(self.need("slug", self.p.slug.as_ref())?)
    }
    pub fn name(&self, given: &str) -> Result<String> {
        let name = normal(given);
        if name.is_err() {
            let access = self.access();
            let source = self.p.source_id.as_deref();
            for s in access.sources.iter().map(|s| &*s.id) {
                if source.is_none_or(|only| only == s) {
                    self.is_not_without_a_file(s, given)?;
                }
            }
        }
        name
    }
    /// A copy of another brain has pages whose names no file can have, such as `people/müller`. Whoever names one doesn't mean `people/muller`.
    fn is_not_without_a_file(&self, source: &str, given: &str) -> Result<()> {
        let found = self.unsayable(source, given)?;
        found.map_or(Ok(()), |(_, page)| without_a_file(source, &page))
    }
    fn unsayable(&self, source: &str, given: &str) -> Result<Option<(u64, Page)>> {
        let given: String = given.trim().nfc().collect();
        for name in BTreeSet::from([given.to_lowercase(), given]) {
            let found = self.number_of(&name, source, false)?;
            if let Some(found) = found.filter(|f| f.1.path.is_empty()) {
                return Ok(Some(found));
            }
        }
        Ok(None)
    }
    /// The page that he names so, if it has no file.
    pub fn without_file(&self, source: &str, given: &str) -> Result<Option<Page>> {
        Ok(self.no_file_at(source, given)?.map(|f| f.1))
    }
    fn no_file_at(&self, source: &str, given: &str) -> Result<Option<(u64, Page)>> {
        if let Some(found) = self.unsayable(source, given)? {
            return Ok(Some(found));
        }
        let Ok(slug) = normal(given) else {
            return Ok(None);
        };
        let called = self.number_of(&slug, source, true)?;
        Ok(called.filter(|f| f.1.path.is_empty()))
    }
    /// A page without a file, as the store has it for him. It has the text and the rights of every other page, so it's read like one.
    fn in_store(&self, source: &str, given: &str) -> Result<Option<(Shown, Body)>> {
        let Some((number, page)) = self.no_file_at(source, given)? else {
            return Ok(None);
        };
        self.as_stored(source, number, page)
    }
    fn as_stored(&self, source: &str, number: u64, page: Page) -> Result<Option<(Shown, Body)>> {
        let now = self.host.store().snapshot()?;
        let Some(body) = now.read_body(&self.who.caller, number)? else {
            return Ok(None);
        };
        let kept = now.unchecked().get::<Page>(number, 0)?;
        let file = text_of_row(&page, &kept.unwrap_or_default().kept, &body);
        let shown = Shown {
            source: source.into(),
            number,
            page,
            path: String::new(),
            seen: file.clone(),
            file,
            newest: Newest {
                bytes: None,
                base: Base::Nothing,
                state: State::Over,
            },
        };
        Ok(Some((shown, body)))
    }
    fn number_of(&self, name: &str, source: &str, also: bool) -> Result<Option<(u64, Page)>> {
        let now = self.host.store().snapshot()?;
        let number = if also {
            now.unchecked().page_meant(source, name, false)?
        } else {
            now.unchecked().page_at(source, name)?
        };
        let Some(number) = number else {
            return Ok(None);
        };
        Ok(now
            .read_page(&self.who.caller, number)?
            .map(|page| (number, page)))
    }
    /// The page of this name in one source, if he may read it. To him, one that he may not read isn't there. Whoever changes a page names it as it's called
    /// now, so that nothing happens to another.
    pub fn page(&self, source: &str, name: &str) -> Result<Option<Shown>> {
        self.page_by(source, name, false)
    }
    /// The same, or the page that was called so before, or has it as another name.
    pub fn page_called(&self, source: &str, name: &str) -> Result<Option<Shown>> {
        self.page_by(source, name, true)
    }
    fn page_by(&self, source: &str, name: &str, also: bool) -> Result<Option<Shown>> {
        for given in [&self.p.slug, &self.p.entity].into_iter().flatten() {
            let given = given.split("#line=").next().unwrap_or(given);
            if given != name && normal(given).is_ok_and(|n| n == name) {
                self.is_not_without_a_file(source, given)?;
            }
        }
        for _ in 0..TRIES {
            let Some((number, page)) = self.number_of(name, source, also)? else {
                return Ok(None);
            };
            if page.path.is_empty() {
                return without_a_file(source, &page);
            }
            if self.host.is_gone(source) {
                return Ok(self.as_stored(source, number, page)?.map(|s| s.0));
            }
            let path = self.host.path(source, &page.slug)?;
            let newest = self.host.file(source, &path)?;
            // He may read the page now, and this is what it says now.
            let still = self
                .host
                .store()
                .snapshot()?
                .read_page(&self.who.caller, number)?;
            let (Some(page), Some(file)) = (still, text_of(&newest)?) else {
                continue;
            };
            if self.host.file(source, &path)?.bytes == newest.bytes {
                // The store keeps what it could read last, and that may have been open.
                if !is_open(&file) && !self.owns(&self.access(), source) {
                    return Ok(None);
                }
                let seen = self.seen(source, &file);
                return Ok(Some(Shown {
                    source: source.into(),
                    number,
                    page,
                    path,
                    file,
                    seen,
                    newest,
                }));
            }
        }
        refuse(
            "revision_conflict",
            "The page changes too often to be read.",
            "Try again in a moment.",
        )
    }
    /// The page in the named source, or in the first that has it, his own first.
    /// With it comes its text, if it has no file.
    pub fn find(&self, given: &str) -> Result<Option<(Shown, Option<Body>)>> {
        let name = normal(given);
        let only = self.p.source_id.clone();
        for source in only.map_or_else(|| self.in_order(), |s| vec![s]) {
            if let Some((page, body)) = self.in_store(&source, given)? {
                return Ok(Some((page, Some(body))));
            }
            if let Ok(name) = &name
                && let Some(page) = self.page_called(&source, name)?
            {
                return Ok(Some((page, None)));
            }
        }
        name.map(|_| None)
    }
    fn in_order(&self) -> Vec<String> {
        let access = self.access();
        let mut all: Vec<String> = self
            .usual(&access)
            .into_iter()
            .chain(self.his(&access))
            .collect();
        for s in self
            .host
            .sources()
            .into_iter()
            .chain(access.sources.iter().map(|s| s.id.clone()))
        {
            if !all.contains(&s) {
                all.push(s);
            }
        }
        all
    }
    /// He read it in one source and says nothing of it now. It would be a second page here, and one that he has marked private could be open.
    pub fn not_elsewhere(&self, source: &str, name: &str) -> Result<()> {
        if self.p.source_id.is_some() {
            return Ok(());
        }
        let mut others = Vec::new();
        for s in self.in_order().into_iter().filter(|s| s != source) {
            if self.page_called(&s, name)?.is_some() {
                others.push(s);
            }
        }
        if others.is_empty() {
            return Ok(());
        }
        let others = others.join(" and ");
        refuse(
            "invalid_params",
            format!(
                "{name} isn't in the source {source}, where this would go, but in {others}. Nothing was changed."
            ),
            format!(
                "Pass source_id: {others} to change that page, or source_id: {source} for another one of the same name."
            ),
        )
    }

    /// Gives up a save that waits to be merged.
    pub fn to_cancel(&self, number: &str) -> Ask<'_> {
        let p = Params {
            request_id: Some(format!("cancel {number}")),
            settles: Some(number.into()),
            reason: self.p.reason.clone(),
            ..Params::default()
        };
        Ask {
            host: self.host,
            who: self.who,
            name: self.name,
            p,
            asked: json!({ "cancel": number }),
        }
    }

    pub fn number(&self, request: &str) -> String {
        let who = self
            .who
            .caller
            .member
            .as_deref()
            .unwrap_or(if self.who.caller.local { "" } else { "?" });
        hash(&[who, request])[..32].into()
    }
    /// Whom Git names for it.
    pub fn person(&self, access: &Access) -> gbrain_git::Who {
        let id = self
            .who
            .caller
            .member
            .as_ref()
            .unwrap_or(&access.settings.owner);
        let email = access
            .members
            .get(id)
            .map(|m| m.email.clone())
            .unwrap_or_default();
        gbrain_git::Who {
            name: if id.is_empty() {
                "owner".into()
            } else {
                id.clone()
            },
            email,
        }
    }
    pub fn finished(&self, number: &str, asked: &str, plan: &Plan) -> Result<Save> {
        let why = self.p.reason.as_deref().map_or("", str::trim);
        if why.chars().count() > REASON_MOST {
            return refuse(
                "invalid_params",
                format!("reason is longer than {REASON_MOST} characters."),
                "Shorten it.",
            );
        }
        let save = Save {
            id: number.into(),
            files: plan.files.clone(),
            who: self.person(&self.access()),
            with: self
                .who
                .program
                .clone()
                .or_else(|| self.who.key.clone())
                .unwrap_or_default(),
            why: if why.is_empty() {
                self.name.into()
            } else {
                why.into()
            },
            at: self.who.now,
            settles: self.p.settles.iter().cloned().collect(),
            asked: asked.into(),
        };
        save.check().or_else(|why| {
            refuse(
                "invalid_params",
                format!("That can't be saved: {why}."),
                "Choose another name for the page.",
            )
        })?;
        Ok(save)
    }

    /// Saves what `make` finishes, once. It's asked again if somebody was quicker.
    pub fn save(&self, make: impl Fn() -> Result<Plan>) -> Result<Value> {
        self.save_with(make, |plan, save, check| {
            (self.host).save(&plan.source, save, plan.loose.clone(), plan.answer.clone(), check)
        })
    }
    pub fn save_with(
        &self,
        make: impl Fn() -> Result<Plan>,
        write: impl Fn(&Plan, Save, &Check) -> Result<Known>,
    ) -> Result<Value> {
        let request = self.need("request_id", self.p.request_id.as_ref())?;
        let mut asked = self.asked.clone();
        asked["request_id"] = Value::Null;
        if let Some(said) = &self.p.asked_as {
            asked = said.clone().into();
        }
        let (number, asked) = (self.number(request), hash(&[self.name, &asked.to_string()]));
        for _ in 0..TRIES {
            if let Some(known) = self.host.known(&number)? {
                if known.asked.as_ref().is_some_and(|a| *a != asked) {
                    return refuse(
                        "idempotency_conflict",
                        "This request_id was used for something else. Nothing was saved.",
                        "Use a new request_id for each new save, and the old one only to repeat the same call.",
                    );
                }
                if !self.reads(&known.source) {
                    return refuse(
                        "permission_denied",
                        format!("You can't read the source {} any more.", known.source),
                        "Ask the brain's owner for access.",
                    );
                }
                return self.receipt(&known, request);
            }
            let before = self.access();
            let mut plan = make()?;
            self.say_who_reads(&mut plan);
            self.check_rules(&plan)?;
            let check = |access: &Access| {
                // What he may do was looked up while the save was made.
                if *access != *before {
                    return refuse("changed_meanwhile", "", "");
                }
                self.may_write(access, &plan.source)?;
                if plan.is_private {
                    self.check_private(access, &plan.source)
                } else {
                    Ok(())
                }
            };
            let save = self.finished(&number, &asked, &plan)?;
            match write(&plan, save, &check) {
                Err(e) if e.code == "changed_meanwhile" => {}
                // The other file may be one that he can't read.
                Err(e)
                    if e.code == "page_identity_changed"
                        && !self.owns(&self.access(), &plan.source) =>
                {
                    return name_taken();
                }
                Err(e) => return Err(e),
                Ok(known) => return self.receipt(&known, request),
            }
        }
        refuse(
            "revision_conflict",
            "The page changes too often. Nothing was saved.",
            "Try again in a moment with the same request_id.",
        )
    }

    /// What he is told about a confirmed save, the first time and every time he asks again.
    pub fn receipt(&self, known: &Known, request: &str) -> Result<Value> {
        // It's gone if the brain was rebuilt since.
        let mut out = if known.answer.is_object() {
            known.answer.clone()
        } else {
            json!({ "status": "already_saved" })
        };
        if let Some(fact) = out.as_object_mut().and_then(|o| o.remove("fact"))
            && let Some(id) = self.id_of(&known.source, &fact)?
        {
            out["id"] = id.clone().into();
            out["status_text"] = format!(
                "{} (fact #{id})",
                out["status_text"].as_str().unwrap_or_default()
            )
            .into();
        }
        out["source_id"] = known.source.clone().into();
        out["request_id"] = request.into();
        if out["noop"] == true || out["status"] == "duplicate" {
            return Ok(out);
        }
        out["state"] = match known.state {
            State::Held(_) => "conflict",
            State::TakenOut { .. } => "undone",
            _ => "committed",
        }
        .into();
        // The page that the answer names can have stayed here while Git gets the others. A brain that was made again names none.
        let half = match known.state {
            State::Waiting(_) | State::InGit { .. } => self.host.known(&half_of(&known.id))?,
            // Given up, this page is as it was too.
            State::Over if self.host.known(&format!("{}:back", known.id))?.is_none() => self.host.known(&half_of(&known.id))?,
            _ => None,
        };
        let page = out["page"].as_str();
        let here = half.filter(|h| match page.map(|p| self.host.path(&known.source, p)) {
            Some(Ok(path)) => (h.save.iter()).any(|s| s.files.iter().any(|f| f.path == path)),
            _ => out["status"] == "already_saved",
        });
        let kept = page.map_or("A part of this".to_owned(), |p| format!("The page {p}"));
        out["persistence"] = self.in_git(&known.source, here.as_ref().map_or(&known.state, |h| &h.state));
        if here.is_some_and(|h| h.state == State::Private) {
            out["persistence"]["git_reason"] = format!("{kept} is kept on this machine and in no commit. What this changed on other pages goes into Git.").into();
        }
        Ok(out)
    }

    /// In the fields that today's GBrain has for it.
    pub fn in_git(&self, source: &str, state: &State) -> Value {
        let mut out = json!({ "mode": "filesystem", "file_written": true });
        let (state, reason) = match state {
            State::Waiting(None) => (
                "queued",
                "It's saved on this machine and goes into Git within seconds.".to_owned(),
            ),
            State::Waiting(Some(why)) => (
                "queued",
                format!(
                    "It's saved on this machine. It goes into Git once somebody has finished this in the checkout: {why}."
                ),
            ),
            State::Private => {
                let access = self.access();
                let his = self
                    .who
                    .caller
                    .member
                    .as_ref()
                    .unwrap_or(&access.settings.owner);
                let own: Vec<String> = self
                    .host
                    .sources()
                    .into_iter()
                    .filter(|s| access.private_to(s) == Some(his))
                    .collect();
                let instead = if own.is_empty() {
                    String::new()
                } else {
                    format!(
                        " Saved in the source {}, it would be in Git, in a repository that is only his.",
                        own.join(" or ")
                    )
                };
                (
                    "private",
                    format!(
                        "It's private, so it's kept on this machine and in no commit.{instead}"
                    ),
                )
            }
            State::Held(why) => {
                let what = match why {
                    Held::Conflict => ("conflict", "Git has another version of the same lines"),
                    Held::Undone => (
                        "undone",
                        "Somebody's editor had the older text open and put it back",
                    ),
                };
                (
                    what.0,
                    format!(
                        "{}, and that one counts. If this save has something to keep, merge it into the page. Then whoever made it, or the source's owner, cancels it.",
                        what.1
                    ),
                )
            }
            State::TakenOut { commit } => (
                "undone",
                format!(
                    "Somebody took its commit {commit} out of the branch, so what Git has now counts. If this save has something to keep, make it again with a new request_id."
                ),
            ),
            State::Over => (
                "superseded",
                "A later save took its place before it went into Git, or it had nothing for Git."
                    .into(),
            ),
            State::InGit { commit, pushed } => {
                out["git_commit"] = commit.clone().into();
                let now = self.host.now(source);
                // The files it names may be private.
                let owns = self.owns(&self.access(), source);
                let why = now.push.map(|why| if owns { why } else { "the last push didn't work, and the brain's owner sees why with gbrain-engine status".into() });
                match why {
                    _ if *pushed => ("pushed", String::new()),
                    Some(why) => ("committed", format!("It's only on this machine: {why}.")),
                    None if now.pushes => ("committed", "It's pushed within a minute.".into()),
                    None => (
                        "committed",
                        "It's only on this machine: nobody has turned on pushing for this source."
                            .into(),
                    ),
                }
            }
        };
        out["git_state"] = state.into();
        if !reason.is_empty() {
            out["git_reason"] = reason.into();
        }
        out
    }
}

/// It says the same of every page that he can't read, deleted or not, and of a file that is no page.
pub(crate) fn name_taken<T>() -> Result<T> {
    refuse(
        "page_not_found",
        "That name can't be used in this source. Nothing was saved.",
        "Choose another name for the page. If you deleted a private page of that name, restore_page brings it back.",
    )
}

/// Only a copy of another brain has such pages.
pub(crate) fn without_a_file<T>(source: &str, page: &Page) -> Result<T> {
    refuse(
        "engine_capability_missing",
        format!(
            "{} in the source {source} came into this copy without a file, so it can be found and read, but not changed. Nothing was changed.",
            page.slug
        ),
        "gbrain engine compare says why. Change it in the brain that this is a copy of.",
    )
}

/// The row of a page without a file, written like one. Each field is one line that is JSON and YAML too.
fn text_of_row(page: &Page, kept: &Value, body: &Body) -> String {
    let mut fields = page.frontmatter.as_object().cloned().unwrap_or_default();
    let tags = tags_of_row(page, kept);
    if !tags.is_empty() {
        fields.insert("tags".into(), tags.into());
    }
    for (name, value) in [("type", &page.kind), ("title", &page.title)] {
        fields.insert(name.into(), value.as_str().into());
    }
    let head = fields.iter().fold(String::new(), |all, (name, value)| {
        format!("{all}{}: {value}\n", Value::from(name.as_str()))
    });
    let timeline = match &*body.timeline {
        "" => String::new(),
        t => format!("\n\n<!-- timeline -->\n\n{t}"),
    };
    format!("---\n{head}---\n\n{}{timeline}\n", body.truth)
}
/// Such a page has its tags in the rows that came with it.
pub(crate) fn tags_of_row(page: &Page, kept: &Value) -> Vec<String> {
    if let Some(all) = page.frontmatter["tags"].as_array() {
        return all.iter().filter_map(|t| t.as_str().map(Into::into)).collect();
    }
    let rows = kept["rows"]["tags"].as_array();
    let tag = |row: &Value| {
        let row: Value = serde_json::from_str(row.as_str()?).ok()?;
        row["tag"].as_str().map(Into::into)
    };
    rows.into_iter().flatten().filter_map(tag).collect()
}

/// A page's name as the brain reads it from its file: `Café` is `cafe`.
pub(crate) fn normal(given: &str) -> Result<String> {
    let slug: String = given.trim().to_lowercase().nfc().collect();
    let goes_on =
        |c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-') || is_combining_mark(c);
    if slug.len() > SLUG_MOST
        || !slug.split('/').all(|p| {
            p.starts_with(|c: char| c.is_alphanumeric() || c == '_') && p.chars().all(goes_on)
        })
    {
        return refuse(
            "invalid_params",
            format!("{given} can't be the name of a page."),
            "Use letters, digits, '.', '_' and '-', with '/' between folders: people/alice-example.",
        );
    }
    Ok(gbrain_pages::slug(&slug))
}

/// The version he read has to be the newest one, so that nothing somebody else wrote is lost.
pub(crate) fn expect(p: &Params, now: Option<&str>) -> Result<()> {
    match (&p.expected_revision, now) {
        _ if p.force => Ok(()),
        (None, None) => Ok(()),
        (Some(e), Some(file)) if *e == revision(file) => Ok(()),
        (None, Some(_)) => refuse(
            "revision_required",
            "The page is there already. Nothing was saved.",
            "Read it with get_page and include_content: true, and pass its revision as expected_revision.",
        ),
        (Some(_), now) => refuse(
            "revision_conflict",
            now.map_or("The page is gone since you read it. Nothing was saved.".into(), |f| format!("The page changed since you read it, and is at revision {} now. Nothing was saved.", revision(f))),
            "Read it again with get_page and include_content: true, make your change on that text, and pass its revision with a new request_id.",
        ),
    }
}
