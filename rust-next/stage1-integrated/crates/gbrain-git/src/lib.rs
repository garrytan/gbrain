//! Brings confirmed saves into a source's Git repository, and says what Git has that the store doesn't.
//!
//! It knows paths and bytes, and nothing about pages, facts, links or who may read them. Git is always right: a save goes on top of Git's version
//! of a file if it was made from that one, or if both changes merge without a conflict. Otherwise it stays held until somebody settles it. An edit
//! that a person hasn't committed is never committed or overwritten; saves to that file wait.
#![forbid(unsafe_code)]

mod files;
mod made;
pub mod mirror;
mod pass;
mod repo;
mod run;

pub use made::New;
pub use pass::{Done, Held, Pass};
pub use repo::{By, Changed, FilesOf, InGit, Pushed, Remote, Repo, Times, repository_of};
pub use run::check as check_git;

use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug)]
pub enum Error {
    /// Somebody else changed something meanwhile. Looking again helps.
    Moved(String),
    /// This name stands for a folder, a link or something else that is no file.
    NotAFile(String),
    /// Git can't do it, and says why.
    Git(String),
    Io(std::io::Error),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::Moved(what) => write!(f, "changed meanwhile: {what}"),
            Self::NotAFile(name) => write!(f, "{name} is not a file"),
            Self::Git(why) => write!(f, "git: {why}"),
            Self::Io(e) => e.fmt(f),
        }
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
pub type Result<T> = std::result::Result<T, Error>;

/// Called at every place where a crash leaves something else behind. Tests stop there.
pub type Step = Arc<dyn Fn(&'static str) + Send + Sync>;

/// Who made a change, as Git shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Who {
    pub name: String,
    pub email: String,
}

/// One confirmed save: whole files, all of them or none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Save {
    /// Chosen by the caller. It's in the commit, so the same save is never made twice.
    pub id: String,
    pub files: Vec<File>,
    pub who: Who,
    /// The program it was made with.
    #[serde(default)]
    pub with: String,
    pub why: String,
    /// Seconds since 1970.
    pub at: u64,
    /// Held saves that this one takes the place of.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settles: Vec<String>,
    /// The hash of the request it was made for, if the request didn't have these files in it. A page can have changed until it's asked again.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub asked: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct File {
    /// From the source's folder.
    pub path: String,
    /// `None`: the file is gone.
    pub bytes: Option<Bytes>,
    /// The version the change was made from. Of a moved file, the one under its old path.
    pub base: Base,
    /// Where it was before, if it was moved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Base {
    /// There was no such file.
    Nothing,
    /// Git's version in this commit.
    Commit(String),
    /// That of a save that was waiting too.
    Bytes(Bytes),
}

/// A file's bytes, as text where they are.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Packed", into = "Packed")]
pub struct Bytes(pub Vec<u8>);
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Packed {
    Text(String),
    Bytes(Vec<u8>),
}
impl From<Packed> for Bytes {
    fn from(p: Packed) -> Self {
        Self(match p {
            Packed::Text(t) => t.into_bytes(),
            Packed::Bytes(b) => b,
        })
    }
}
impl From<Bytes> for Packed {
    fn from(b: Bytes) -> Self {
        String::from_utf8(b.0).map_or_else(|e| Self::Bytes(e.into_bytes()), Self::Text)
    }
}
impl std::fmt::Debug for Bytes {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "{:?}", String::from_utf8_lossy(&self.0))
    }
}

impl Save {
    /// Refuses what Git or another reader of the repository would take for something else.
    pub fn check(&self) -> std::result::Result<(), &'static str> {
        if self.id.is_empty()
            || self.id.len() > 200
            || !self.id.bytes().all(|b| b.is_ascii_graphic() && b != b',')
        {
            return Err("bad_save_id");
        }
        if !self.asked.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("bad_hash");
        }
        let mut paths: Vec<&str> = Vec::new();
        for f in &self.files {
            paths.push(&f.path);
            paths.extend(f.from.as_deref());
            if f.from.is_some() && f.bytes.is_none() {
                return Err("moved_and_gone");
            }
        }
        if !paths.iter().all(|p| is_plain(p)) {
            return Err("bad_path");
        }
        if paths.iter().any(|p| p.split('/').any(|n| n.len() > 255)) {
            return Err("name_too_long");
        }
        // Git calls a commit with a much later time broken. In milliseconds it's a mistake too.
        if self.at > 253_402_300_799 {
            return Err("bad_time");
        }
        let all = paths.len();
        paths.sort_unstable();
        paths.dedup();
        if paths.len() < all {
            Err("same_path_twice")
        } else {
            Ok(())
        }
    }
    /// What was asked for, so the same number for something else is noticed.
    pub fn asked(&self) -> String {
        if self.asked.is_empty() {
            self.hash()
        } else {
            self.asked.clone()
        }
    }
    fn hash(&self) -> String {
        let what = (&self.files, &self.settles);
        hash(&serde_json::to_vec(&what).unwrap_or_default())[..16].into()
    }
}

/// Stays inside the source's folder on every system, and out of Git's own.
pub fn is_plain(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', '\0', '\n', '\r', ':'])
        && path.split('/').all(|p| {
            let p = p.trim_end_matches(['.', ' ']).to_ascii_lowercase();
            !p.is_empty() && p != ".git" && !p.starts_with("git~")
        })
}

/// Everything that any program has written is on disk when this returns.
pub fn to_disk() {
    rustix::fs::sync();
}

/// How many bytes can still be written to the disk that has this folder. Some disks don't say.
pub fn free(dir: &std::path::Path) -> std::io::Result<Option<u64>> {
    let disk = rustix::fs::statvfs(dir)?;
    Ok((disk.f_blocks > 0).then(|| disk.f_bavail.saturating_mul(disk.f_frsize)))
}

/// SHA-256, in hex.
pub fn hash(b: &[u8]) -> String {
    use sha2::Digest;
    use std::fmt::Write;
    sha2::Sha256::digest(b)
        .iter()
        .fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}
