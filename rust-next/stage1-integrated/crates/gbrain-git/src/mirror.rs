//! The commits of a brain's repositories, kept in one more repository for its backups. It has no files of its own, and nobody works in it.

use crate::run::{git, line, output, run};
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}
const KEPT: &str = "refs/backups";

/// One branch of a repository, with what this crate needs to go on with it in another place.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Branch {
    /// Its checkout, as it was then.
    pub at: PathBuf,
    /// Such as `main`.
    pub name: String,
    /// `None` if it has no commit yet.
    pub commit: Option<String>,
    /// The commits of `refs/worktree/gbrain`: what each remote was known to have.
    pub known: BTreeMap<String, String>,
    /// By name, without a password.
    pub remotes: BTreeMap<String, String>,
    /// Name of a remote and branch there.
    pub upstream: Option<(String, String)>,
    /// `sha1` or `sha256`.
    pub format: String,
}

/// The checkout that this folder is in, and the folder's place in it.
pub fn checkout_of(root: &Path) -> Result<(PathBuf, String)> {
    let top = line(git(root).args(["rev-parse", "--path-format=absolute", "--show-toplevel"]))?;
    Ok((top.into(), line(git(root).args(["rev-parse", "--show-prefix"]))?))
}
/// How much its commits take on the disk, about.
pub fn size_of(root: &Path) -> Result<u64> {
    let said = text(&output(git(root).args(["count-objects", "-v"]), b"")?);
    let of = |what: &str| said.lines().find_map(|l| l.strip_prefix(what)?.trim().parse::<u64>().ok()).unwrap_or(0);
    Ok((of("size:") + of("size-pack:")) * 1024)
}
/// Whoever is asked for one has it from there again.
fn without_password(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.into();
    };
    let end = rest.find('/').unwrap_or(rest.len());
    match rest[..end].rsplit_once('@') {
        Some((who, host)) if scheme.starts_with("http") || who.contains(':') => {
            let name = who.split_once(':').map_or("", |w| w.0);
            let name = if name.is_empty() || scheme.starts_with("http") { String::new() } else { format!("{name}@") };
            format!("{scheme}://{name}{host}{}", &rest[end..])
        }
        _ => url.into(),
    }
}

impl Branch {
    pub fn of(root: &Path, name: &str) -> Result<Self> {
        let ask = |args: &[&str]| Ok::<_, Error>(text(&run(git(root).args(args), b"")?.1).trim().to_owned());
        let mut known = BTreeMap::new();
        for l in ask(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/worktree/gbrain"])?.lines() {
            // What a pass was at when it was cut short is made again.
            if let Some((at, commit)) = l.split_once(' ').filter(|l| l.0.matches('/').count() > 3) {
                known.insert(at.to_owned(), commit.to_owned());
            }
        }
        let mut remotes = BTreeMap::new();
        for r in ask(&["remote"])?.lines() {
            remotes.insert(r.to_owned(), without_password(&ask(&["config", "--get", &format!("remote.{r}.url")])?));
        }
        let of = |what: &str| ask(&["config", "--get", &format!("branch.{name}.{what}")]);
        let upstream = (of("remote")?, of("merge")?);
        let commit = ask(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}^{{commit}}")])?;
        Ok(Self {
            at: checkout_of(root)?.0,
            name: name.into(),
            commit: Some(commit).filter(|c| !c.is_empty()),
            known,
            remotes,
            upstream: Some(upstream).filter(|u| !u.0.is_empty() && !u.1.is_empty()),
            format: line(git(root).args(["rev-parse", "--show-object-format"]))?,
        })
    }
    fn all<'a>(&'a self, also: &'a [String]) -> BTreeSet<&'a String> {
        self.commit.iter().chain(self.known.values()).chain(also).collect()
    }
}

/// Whether the branch has a newest commit that can't be read.
pub fn has_lost_its_tip(root: &Path, branch: &str) -> Result<bool> {
    let name = format!("refs/heads/{branch}");
    let is = |what: &str| Ok::<_, Error>(run(git(root).args(["rev-parse", "--verify", "--quiet", what]), b"")?.0);
    Ok(is(&name)? && !is(&format!("{name}^{{commit}}"))?)
}
/// Whether the repository of this folder has the commit.
pub fn has(root: &Path, commit: &str) -> bool {
    run(git(root).args(["cat-file", "-e", &format!("{commit}^{{commit}}")]), b"").is_ok_and(|r| r.0)
}

/// How to get what a clone with a filter lacks, or `None` for one that has none. `git clone --filter` leaves out the older files until somebody asks for
/// them, so nothing can be made again from it alone.
pub fn how_to_fill(root: &Path) -> Option<String> {
    let said = text(&run(git(root).args(["config", "--name-only", "--get-regexp", r"^remote\..*\.partialclonefilter$"]), b"").ok()?.1);
    let remote = said.lines().next()?.strip_prefix("remote.")?.strip_suffix(".partialclonefilter")?.to_owned();
    let (at, remote, filter) = (quoted(&root.to_string_lossy()), quoted(&remote), quoted(&format!("remote.{remote}.partialclonefilter")));
    // `--no-filter` is for that fetch alone. With the setting, the next one leaves something out again.
    Some(format!("git -C {at} fetch --refetch --no-filter {remote} && git -C {at} config --unset-all {filter}"))
}
fn quoted(word: &str) -> String {
    let is_plain = |c: char| c.is_ascii_alphanumeric() || "/._-+@".contains(c);
    if word.chars().all(is_plain) { word.into() } else { format!("'{}'", word.replace('\'', r"'\''")) }
}

/// What is wrong with a repository's objects and names, if something is. It reads all of them.
fn damage(at: &Path) -> Result<Option<String>> {
    let (ok, out, why) = run(git(at).args(["fsck", "--full", "--no-dangling", "--no-progress"]), b"")?;
    if ok {
        return Ok(None);
    }
    // Old tools have made commits that Git finds odd: `error in commit <hash>: missingEmail: …`. Those are as whole as they were.
    let is_only_odd = |l: &str| l.starts_with("error in ") && l.split(": ").nth(1).is_some_and(|id| id.chars().all(|c| c.is_ascii_alphanumeric()));
    let out = text(&out);
    let mut all = why.lines().chain(out.lines()).filter(|l| !l.starts_with("notice: ") && !l.starts_with("warning"));
    let Some(first) = all.next() else {
        return Ok(Some("git fsck didn't say what".into()));
    };
    Ok(std::iter::once(first).chain(all).find(|l| !is_only_odd(l)).map(str::to_owned))
}

/// In the folder `at`. A repository has one kind of hash, so there is one more for the newer kind if somebody uses it.
pub struct Mirror {
    at: PathBuf,
}
impl Mirror {
    pub fn new(at: &Path) -> Self {
        Self { at: at.into() }
    }
    fn folder(&self, format: &str) -> PathBuf {
        if format == "sha1" { self.at.clone() } else { self.at.with_extension(format) }
    }
    /// Those that are there.
    fn folders(&self) -> impl Iterator<Item = PathBuf> {
        ["sha1", "sha256"].map(|f| self.folder(f)).into_iter().filter(|f| f.join("HEAD").exists())
    }
    /// How much it takes on the disk, about.
    pub fn size(&self) -> Result<u64> {
        self.folders().map(|f| size_of(&f)).sum()
    }
    /// Begins anew if something in it is damaged, and says what. What was there goes to `aside`, for the backups that need it, and without that it goes away.
    pub fn renew(&self, aside: Option<&Self>) -> Result<Option<String>> {
        let mut said = None;
        for format in ["sha1", "sha256"] {
            let at = self.folder(format);
            if !at.join("HEAD").exists() {
                continue;
            }
            let Some(why) = damage(&at)? else { continue };
            match aside.map(|a| a.folder(format)) {
                Some(aside) => std::fs::rename(&at, aside)?,
                None => std::fs::remove_dir_all(&at)?,
            }
            said.get_or_insert(why);
        }
        Ok(said)
    }
    /// Whether it has all that `b` needs, and these commits.
    pub fn has(&self, b: &Branch, also: &[String]) -> bool {
        let at = self.folder(&b.format);
        b.all(also).iter().all(|c| at.join("HEAD").exists() && has(&at, c))
    }
    /// Whether it has this commit of whatever repository.
    pub fn has_commit(&self, commit: &str) -> bool {
        self.folders().any(|at| has(&at, commit))
    }
    /// Takes in what `b` needs, and these commits too, under a name of its own.
    pub fn take(&self, b: &Branch, also: &[String], name: &str) -> Result<()> {
        let to = self.folder(&b.format);
        if !to.join("HEAD").exists() {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&to)?;
            output(git(&to).args(["init", "-q", "--bare", "--shared=0600", "--template=", &format!("--object-format={}", b.format), "."]), b"")?;
        }
        let all = b.all(also);
        if all.is_empty() {
            return Ok(());
        }
        // What an earlier clone left out is taken in once the repository has it. A branch that is cut off itself would take it from the others again.
        let cut = match std::fs::read_to_string(b.at.join(line(git(&b.at).args(["rev-parse", "--git-path", "shallow"]))?)) {
            Ok(cut) if to.join("shallow").exists() => cut,
            _ => String::new(),
        };
        let (mut whole, mut cut_off) = (Vec::new(), Vec::new());
        for (n, commit) in all.iter().enumerate() {
            let first = if cut.is_empty() { String::new() } else { text(&output(git(&b.at).args(["rev-list", "--max-parents=0", commit]), b"")?) };
            let to = if first.lines().any(|f| cut.lines().any(|c| c == f)) { &mut cut_off } else { &mut whole };
            to.push(format!("+{commit}:{KEPT}/{name}/{n}"));
        }
        for (wanted, is_whole) in [(cut_off, false), (whole, true)] {
            if wanted.is_empty() {
                continue;
            }
            let mut c = git(&to);
            // By its folder, so nothing goes over the network, and any commit can be asked for.
            c.args(["-c", "protocol.version=2", "-c", "protocol.file.allow=always"]);
            c.args(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--update-shallow"]);
            c.args((is_whole && to.join("shallow").exists()).then_some("--depth=2147483647")).arg(&b.at).args(wanted);
            output(&mut c, b"")?;
        }
        Ok(())
    }
    /// Removes what only backups need that aren't among these, and what a fetch that was cut short has left. Nobody else may use the folder meanwhile.
    /// `has_room` is asked before it's packed anew, which takes as much room again for a while.
    pub fn keep(&self, names: &BTreeSet<String>, has_room: impl Fn(u64) -> bool) -> Result<()> {
        for at in self.folders() {
            clean(&at)?;
            let all = text(&output(git(&at).args(["for-each-ref", "--format=%(refname)", KEPT]), b"")?);
            let is_gone = |r: &&str| r.split('/').nth(2).is_none_or(|n| !names.contains(n));
            let gone: String = all.lines().filter(is_gone).map(|r| format!("delete {r}\n")).collect();
            if !gone.is_empty() {
                output(git(&at).args(["update-ref", "--stdin"]), gone.as_bytes())?;
            }
            if has_room(size_of(&at)?) {
                let settings = ["gc.auto=4096", "gc.autoPackLimit=30", "gc.autoDetach=false", "gc.reflogExpire=now"];
                output(git(&at).args(settings.iter().flat_map(|s| ["-c", s])).args(["gc", "-q", "--auto", "--prune=now"]), b"")?;
            }
        }
        Ok(())
    }
    /// Makes the repository again in a folder that isn't there, with a checkout of the branch. Without `history` it has only the newest commits.
    pub fn give(&self, b: &Branch, also: &[String], to: &Path, history: bool) -> Result<()> {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(to)?;
        output(git(to).args(["init", "-q", "-b", &b.name, &format!("--object-format={}", b.format), "."]), b"")?;
        for (name, url) in &b.remotes {
            output(git(to).args(["remote", "add", "--", name, url]), b"")?;
        }
        if let Some((remote, branch)) = &b.upstream {
            for (what, value) in [("remote", remote), ("merge", branch)] {
                output(git(to).args(["config", &format!("branch.{}.{what}", b.name), value]), b"")?;
            }
        }
        let all = b.all(also);
        if all.is_empty() {
            return Ok(());
        }
        let mut c = git(to);
        c.args(["-c", "protocol.version=2", "-c", "protocol.file.allow=always"]);
        c.args(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--update-shallow"]);
        c.args((!history).then_some("--depth=1")).arg(self.folder(&b.format)).args(all);
        output(&mut c, b"")?;
        let refs: String = b.known.iter().map(|(at, c)| format!("create {at} {c}\n")).collect();
        output(git(to).args(["update-ref", "--stdin"]), refs.as_bytes())?;
        if let Some(c) = &b.commit {
            output(git(to).args(["reset", "-q", "--hard", c]), b"")?;
        }
        Ok(())
    }
}
fn clean(at: &Path) -> Result<()> {
    let mut left = vec![at.join("shallow.lock"), at.join("packed-refs.lock"), at.join("gc.pid"), at.join("config.lock"), at.join("HEAD.lock")];
    let packs = at.join("objects/pack");
    if packs.exists() {
        for f in std::fs::read_dir(packs)? {
            let f = f?;
            if f.file_name().to_string_lossy().starts_with("tmp_") {
                left.push(f.path());
            }
        }
    }
    for f in left {
        match std::fs::remove_file(f) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    // Locks of single names: those are under `refs`, a folder for each backup.
    let refs = at.join(KEPT);
    let folders = refs.read_dir().into_iter().flatten().flatten();
    for f in folders.filter_map(|f| f.path().read_dir().ok()).flatten().flatten() {
        if f.path().extension().is_some_and(|e| e == "lock") {
            std::fs::remove_file(f.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn no_password_of_a_remote_goes_into_a_backup() {
    for (url, without) in [
        ("https://alice:t0ken@example.com/notes.git", "https://example.com/notes.git"),
        ("https://t0ken@example.com/notes.git", "https://example.com/notes.git"),
        ("https://example.com/a@b", "https://example.com/a@b"),
        ("ssh://git@example.com:22/notes", "ssh://git@example.com:22/notes"),
        ("ssh://git:t0ken@example.com/notes", "ssh://git@example.com/notes"),
        ("git@example.com:notes.git", "git@example.com:notes.git"),
        ("/srv/notes.git", "/srv/notes.git"),
    ] {
        assert_eq!(without_password(url), without);
    }
}
