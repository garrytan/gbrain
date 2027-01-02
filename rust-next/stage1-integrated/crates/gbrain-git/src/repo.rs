//! One source's repository.

use crate::files::{Files, read, sync_dir, sync_objects};
use crate::run::{Going, Objects, git, line, output, run};
use crate::{Error, Result, Save, Step, Who};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;
use std::fs;
use std::io::{ErrorKind, Write as _};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

/// Names the saves in a commit: number and hash of each.
pub(crate) const SAVE: &str = "Gbrain-Save";
const OURS: &str = "gbrain <gbrain@localhost>";
/// Holds a pass's commits until the branch has them, where branches are files. In a reftable they have no name until then, as those of `git commit`. What is in `refs/worktree` belongs to one checkout only.
const NEXT: &str = "refs/worktree/gbrain/next";
/// So long an editor with a commit's message is waited for, and so long a commit that needs none.
const MESSAGE: Duration = Duration::from_secs(600);
const MOMENT: Duration = Duration::from_secs(2);
/// Git holds a lock on a branch for milliseconds. One this old is from a Git that was killed.
const OLD_LOCK: Duration = Duration::from_secs(60);
/// After this, a system has written a file to the disk by itself, with a lot to spare.
const LEFT_IN_MEMORY: Duration = Duration::from_secs(600);
/// Files have the time of a clock that ticks less often.
const CLOCK: Duration = Duration::from_secs(2);

pub struct Repo {
    pub(crate) files: Files,
    /// Git's folder for this checkout, and the one all checkouts of the repository share.
    own: PathBuf,
    shared: PathBuf,
    branch: String,
    /// The last commit that is known to be on the disk with all before it, and until when every object is.
    on_disk: Arc<Mutex<(Option<String>, Option<SystemTime>)>>,
    left: Arc<BTreeMap<String, String>>,
    /// Commits that another program knows its remote to have had.
    also: Arc<Vec<String>>,
    /// What saves of the brain's owner say who they are by.
    owner: Arc<Mutex<Option<String>>>,
}
/// Whom the repository's settings name, as author and as committer.
pub(crate) type Named = (String, String);

/// What is to become one commit.
#[derive(Default)]
pub(crate) struct Commit<'a> {
    pub saves: Vec<&'a Save>,
    pub files: BTreeMap<String, Option<Vec<u8>>>,
}
impl Commit<'_> {
    /// The reason if there is one save, and a line for each: its id and hash, who made it with which program, and why.
    fn message(&self) -> String {
        let mut names: Vec<_> = self.saves.iter().map(|s| plain(&s.who.name)).collect();
        names.sort();
        names.dedup();
        let mut m = match self.saves[..] {
            [s] if !s.why.trim().is_empty() => reason(&s.why),
            [_] => match self.files.len() {
                1 => format!("Save {}", self.files.keys().next().expect("one")),
                n => format!("Save {n} files"),
            },
            _ => format!("{} saves by {}", self.saves.len(), names.join(", ")),
        };
        m += "\n\n";
        for s in &self.saves {
            let _ = write!(m, "{SAVE}: {} {} {}", s.id, s.asked(), person(&s.who));
            if !s.with.is_empty() {
                let _ = write!(m, " with {}", plain(&s.with));
            }
            if self.saves.len() > 1 && !s.why.trim().is_empty() {
                let _ = write!(m, ": {}", plain(&s.why));
            }
            m.push('\n');
        }
        m
    }
    /// Whether the brain's owner made any of it, or GBrain itself, which works for him.
    fn is_owners(&self, owner: Option<&str>) -> bool {
        let mut all = self.saves.iter().map(|s| &s.who);
        all.any(|w| owner == Some(&*w.name) || person(w) == OURS)
    }
    /// The author and the committer: whom Git names here if any of it is the owner's. Otherwise whoever made all of it, or GBrain if that's more than one.
    fn by(&self, owner: Option<&str>, named: Option<&Named>) -> Named {
        if let Some(named) = named.filter(|_| self.is_owners(owner)) {
            return named.clone();
        }
        let who = &self.saves[0].who;
        let is_one = self.saves.iter().all(|s| s.who == *who);
        (if is_one { person(who) } else { OURS.into() }, OURS.into())
    }
}
/// Without what would end the message for Git. It wouldn't find the names of the saves then.
fn reason(why: &str) -> String {
    let why = why.replace('\r', "").replace('\0', " ");
    let lines = why.trim().lines().map(|l| {
        let ends = l.contains("------------------------ >8 ------------------------");
        if ends { l.replace('-', "") } else { l.into() }
    });
    lines.collect::<Vec<_>>().join("\n")
}
/// As Git names somebody.
fn person(w: &Who) -> String {
    format!("{} <{}>", plain(&w.name), plain(&w.email))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pushed {
    /// The remote has everything up to this commit.
    Done(String),
    /// Nothing was ever committed.
    Nothing,
    /// Both sides changed the same lines of these files. Somebody has to merge them.
    Conflict(Vec<String>),
    /// Not now, and why.
    Waits(String),
}

/// A save that is in Git.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InGit {
    pub id: String,
    /// The hash of what it asked for.
    pub asked: String,
    pub commit: String,
}

/// Who made a commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    Gbrain,
    /// It takes back another one, and says so. Or saves are in the branch's history no more, as after `git reset`.
    Revert,
    Others,
}

/// What Git has since a commit.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changed {
    /// Every file that is different now. `None`: it's gone.
    pub files: Vec<(String, Option<Vec<u8>>)>,
    /// The ids of what was there before, for `blobs`, by path.
    pub was: BTreeMap<String, String>,
    /// Files that are most of an older one under another name: from there, to here.
    pub moved: Vec<(String, String)>,
    pub saves: Vec<InGit>,
    /// The commit it was asked for is gone, there was none, or too much has changed to have it in memory at once. `files` is empty then, and `each_file`
    /// gives all there are.
    pub anew: bool,
    /// Files that are left out because their names aren't UTF-8, and whether they are there now.
    pub odd: BTreeMap<String, bool>,
}

/// When files were first and last changed, in seconds since 1970.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Times {
    files: HashMap<String, (u64, u64)>,
    /// The time of the newest commit.
    newest: u64,
}
impl Times {
    /// Of one that only a merge has changed, no commit says it. It's no newer than the newest.
    pub fn of(&self, path: &str) -> Option<(u64, u64)> {
        let newest = (self.newest != 0).then_some((self.newest, self.newest));
        self.files.get(path).copied().or(newest)
    }
}

/// Git's lock on the index, as long as this lives.
struct IndexLock(PathBuf);
impl IndexLock {
    /// A second name of `next`, so after a crash it's known to be ours.
    fn take(next: &Path, own: &Path) -> Result<Option<Self>> {
        let lock = own.join("index.lock");
        match fs::hard_link(next, &lock) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(None),
            r => Ok(r.map(|()| Some(Self(lock)))?),
        }
    }
}
impl Drop for IndexLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}
/// As fast-import reads a name.
/// One file of a commit that Git's raw output names.
#[derive(Default)]
struct Difference {
    commit: String,
    mode: String,
    was: String,
    id: String,
    how: String,
    from: String,
    to: String,
}
fn differences(out: &[u8]) -> Vec<Difference> {
    let mut parts = out.split(|b| *b == 0).map(text);
    let mut commit = String::new();
    let mut all = Vec::new();
    while let Some(part) = parts.next() {
        let Some(head) = part.trim_start().strip_prefix(':') else {
            commit = part.trim().into();
            continue;
        };
        let mut h = head.split(' ').skip(1).map(Into::into);
        let mut next = || h.next().unwrap_or_default();
        let mut d = Difference {
            commit: commit.clone(),
            mode: next(),
            was: next(),
            id: next(),
            how: next(),
            from: parts.next().unwrap_or_default(),
            ..Difference::default()
        };
        d.to = if d.how.starts_with(['R', 'C']) {
            parts.next().unwrap_or_default()
        } else {
            d.from.clone()
        };
        all.push(d);
    }
    all
}
fn quoted(path: &str) -> String {
    format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""))
}
fn plain(s: &str) -> String {
    s.replace(['<', '>', '\n', '\r', '\0'], " ").trim().into()
}

/// Where a branch is pushed to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    pub name: String,
    /// Such as `refs/heads/main`.
    pub branch: String,
}
impl Remote {
    /// Where its branch was when it was last asked.
    fn seen(&self) -> String {
        let short = self.branch.trim_start_matches("refs/heads/");
        format!("refs/worktree/gbrain/remotes/{}/{short}", self.name)
    }
    /// The newest commit that it's known to have had. While its history is a different one, this stays.
    fn had(&self) -> String {
        let short = self.branch.trim_start_matches("refs/heads/");
        format!("refs/worktree/gbrain/had/{}/{short}", self.name)
    }
    /// Where the branch here was when nobody knew what the remote had had. Until that is settled, nothing that was fetched since is a record.
    fn unknown(&self) -> String {
        let short = self.branch.trim_start_matches("refs/heads/");
        format!("refs/worktree/gbrain/unknown/{}/{short}", self.name)
    }
}
fn is_old(lock: &Path) -> bool {
    let at = fs::metadata(lock).and_then(|m| m.modified());
    at.is_ok_and(|t| t.elapsed().unwrap_or_default() > OLD_LOCK)
}
/// What tells a lock from the next one with its name. A file that is made right after another was deleted often gets that one's number.
fn same_lock(lock: &Path) -> Option<(u64, u64, SystemTime)> {
    let m = fs::metadata(lock).ok()?;
    Some((m.dev(), m.ino(), m.modified().ok()?))
}
/// A name that isn't UTF-8. Two of them can look the same here, so nothing is done with such a file.
fn is_odd(path: &str) -> bool {
    path.contains('\u{fffd}')
}
fn is_file(mode: &str) -> bool {
    matches!(mode, "100644" | "100755")
}

/// Git's folder of the repository that this one would be in, also if it isn't there.
pub fn repository_of(folder: &Path) -> Option<PathBuf> {
    let there = folder.ancestors().find(|f| f.is_dir())?;
    line(git(there).args(["rev-parse", "--path-format=absolute", "--git-common-dir"])).ok().map(PathBuf::from)
}

impl Repo {
    /// The repository that `root` is in, or is a folder of. `branch` is the one saves go to, such as `main`.
    pub fn open(root: &Path, branch: &str, step: Step) -> Result<Self> {
        let root = root.canonicalize().map_err(|e| Error::Git(format!("{}: {e}", root.display())))?;
        crate::run::check(&root)?;
        let ask = |what: &str| {
            line(git(&root).args(["rev-parse", "--path-format=absolute", what])).map(PathBuf::from)
        };
        let (top, git_dir) = (ask("--show-toplevel")?, ask("--absolute-git-dir")?);
        let shared = ask("--git-common-dir")?;
        let prefix = line(git(&root).args(["rev-parse", "--show-prefix"]))?;
        let own = git_dir.join("gbrain");
        fs::create_dir_all(own.join("aside"))?;
        if fs::metadata(&own)?.dev() != fs::metadata(&root)?.dev() {
            return Err(Error::Git(format!(
                "{} and {} are on different disks, so a page can't be changed in one step",
                root.display(),
                git_dir.display()
            )));
        }
        let repo = Self {
            files: Files {
                top,
                prefix,
                own,
                step,
            },
            own: git_dir,
            shared,
            branch: format!("refs/heads/{branch}"),
            on_disk: Arc::default(),
            left: Arc::default(),
            also: Arc::default(),
            owner: Arc::default(),
        };
        drop(repo.alone()?);
        Ok(repo)
    }
    /// The same with the whole checkout as its folder.
    pub(crate) fn whole(&self) -> Self {
        Self {
            files: Files {
                top: self.files.top.clone(),
                prefix: String::new(),
                own: self.files.own.clone(),
                step: self.files.step.clone(),
            },
            own: self.own.clone(),
            shared: self.shared.clone(),
            branch: self.branch.clone(),
            on_disk: self.on_disk.clone(),
            left: self.left.clone(),
            also: self.also.clone(),
            owner: self.owner.clone(),
        }
    }
    /// Saves by somebody of this name are committed with the name and address that Git has in its settings here, as if he had run `git commit`.
    pub fn owned_by(&self, name: &str) {
        *self.owner.lock().unwrap() = Some(name.into());
    }
    /// Asked for each commit, since it can be changed at any time. `None` if nobody is set: Git would make up a name of what the machine is called.
    fn whom(&self) -> Result<Option<Named>> {
        let ask = |what: &str| -> Result<Option<String>> {
            let mut c = self.git();
            let (ok, out, _) = run(c.args(["-c", "user.useConfigOnly=true", "var", what]), b"")?;
            // The time is behind the address.
            let said = text(&out);
            Ok(said
                .rfind('>')
                .filter(|_| ok)
                .map(|end| said[..=end].to_string()))
        };
        Ok(ask("GIT_AUTHOR_IDENT")?.zip(ask("GIT_COMMITTER_IDENT")?))
    }
    /// The checkout, and the folder in it that this one is about: empty, or with a slash at its end.
    pub fn folder(&self) -> (&Path, &str) {
        (&self.files.top, &self.files.prefix)
    }
    /// Commits that its remote is known to have had, from before this crate kept that.
    pub fn with_had(mut self, also: Vec<String>) -> Self {
        self.also = Arc::new(also);
        self
    }
    /// Files that another program left here without a commit, by their hash. As long as one is as it was then, it's nobody's edit.
    pub fn with_left(mut self, left: BTreeMap<String, String>) -> Self {
        self.left = Arc::new(left);
        self
    }
    /// Git's folder. Two sources with the same one are in one repository.
    pub fn repository(&self) -> &Path {
        &self.shared
    }

    pub(crate) fn git(&self) -> Command {
        git(&self.files.top)
    }
    /// Held by whoever changes the checkout: a pass, or a push that takes in the other side's commits.
    pub(crate) fn alone(&self) -> Result<fs::File> {
        // Another copy of the repository can have been put here meanwhile, and has none. A repository that isn't there gets nothing.
        for folder in [&self.files.own, &self.files.own.join("aside")] {
            let _ = fs::create_dir(folder);
        }
        let f = fs::File::create(self.files.own.join("lock"))?;
        f.lock()?;
        self.left_locks()?;
        self.after_a_start()?;
        Ok(f)
    }
    pub(crate) fn step(&self, name: &'static str) {
        (self.files.step)(name);
    }
    pub(crate) fn objects(&self) -> Result<Objects> {
        Objects::open(&self.files.top)
    }

    /// The newest commit, or none if nothing was ever committed.
    pub fn head(&self) -> Result<Option<String>> {
        let mut c = self.git();
        c.args(["rev-parse", "--verify", "--quiet", &self.branch]);
        let (ok, out, why) = run(&mut c, b"")?;
        match (ok, why.is_empty()) {
            (true, _) => Ok(Some(text(&out).trim().into())),
            (false, true) => Ok(None),
            (false, false) => Err(Error::Git(why)),
        }
    }

    /// A file as Git has it in this commit.
    pub fn read(&self, commit: &str, path: &str) -> Result<Option<Vec<u8>>> {
        self.read_in(&mut self.objects()?, commit, path)
    }
    pub(crate) fn read_in(
        &self,
        objects: &mut Objects,
        commit: &str,
        path: &str,
    ) -> Result<Option<Vec<u8>>> {
        objects.file(commit, &format!("{}{path}", self.files.prefix))
    }

    /// Whether its branches are in a reftable. Then HEAD's file names a branch that no repository can have. Asked now, since `git refs migrate` changes it.
    fn has_reftable(&self) -> Result<bool> {
        Ok(text(&fs::read(self.own.join("HEAD"))?).trim() == "ref: refs/heads/.invalid")
    }
    /// The folders that say where this checkout's branches and those of all checkouts are.
    fn reftables(&self) -> BTreeSet<PathBuf> {
        [&self.own, &self.shared].map(|d| d.join("reftable")).into()
    }

    /// Why saves have to wait for now, if so.
    pub(crate) fn in_the_middle(&self) -> Result<Option<&'static str>> {
        let at = |f: &str| self.own.join(f);
        let on = if self.has_reftable()? {
            text(&run(self.git().args(["symbolic-ref", "-q", "HEAD"]), b"")?.1)
                .trim()
                .to_string()
        } else {
            text(&fs::read(at("HEAD"))?)
                .trim()
                .trim_start_matches("ref: ")
                .to_string()
        };
        if on != self.branch {
            return Ok(Some("the checkout is on another branch"));
        }
        let all = [
            ("MERGE_HEAD", "a merge isn't finished"),
            ("rebase-merge", "a rebase isn't finished"),
            ("rebase-apply", "a rebase isn't finished"),
            ("CHERRY_PICK_HEAD", "a cherry-pick isn't finished"),
            ("REVERT_HEAD", "a revert isn't finished"),
        ];
        if self.writes_a_message() == Some(true) {
            return Ok(Some("somebody is writing the message of a commit"));
        }
        Ok(all
            .iter()
            .find(|(f, _)| at(f).exists())
            .map(|(_, why)| *why))
    }
    /// `git commit` leaves the index free while somebody writes the message, and gives up if the branch has moved when he's done. It writes the
    /// message's file before that, and the branch afterwards. `Some(false)`: the message was given with the command, so that takes a moment. Whoever
    /// gives up leaves it that way, so an open editor counts only for a while.
    fn writes_a_message(&self) -> Option<bool> {
        let at = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok();
        let moved = [
            self.own.join("logs/HEAD"),
            self.shared.join(&self.branch),
            self.shared.join("packed-refs"),
        ];
        let moved = moved.iter().filter_map(|p| at(p)).max();
        let message = self.own.join("COMMIT_EDITMSG");
        let begun = at(&message).filter(|m| moved.is_none_or(|moved| *m > moved))?;
        let since = begun.elapsed().ok().filter(|t| *t < MESSAGE)?;
        if self.has_reftable().ok()? && !self.is_begun_in_reftable(begun) {
            return None;
        }
        // Git explains itself to an editor, in lines that all begin with the same sign.
        let text = fs::read(&message).ok()?;
        let signs: Vec<u8> = (text.split(|b| *b == b'\n'))
            .map(|l| l.first().copied().unwrap_or_default())
            .collect();
        let explained = |s: &[u8]| b"#;@!$%^&|:".contains(&s[0]) && s.iter().all(|b| *b == s[0]);
        let is_open = signs.windows(3).any(explained);
        (is_open || since < MOMENT).then_some(is_open)
    }

    /// The same where branches are in a reftable. Its files are changed for every other name too, so only one that is older than the message says that no
    /// commit followed. Otherwise HEAD's log does, which knows the second.
    fn is_begun_in_reftable(&self, message: SystemTime) -> bool {
        let changed = |d: &PathBuf| {
            fs::metadata(d.join("tables.list"))
                .and_then(|m| m.modified())
                .ok()
        };
        if self
            .reftables()
            .iter()
            .filter_map(changed)
            .all(|t| t < message)
        {
            return true;
        }
        let mut c = self.git();
        c.args([
            "log",
            "-g",
            "-1",
            "--format=%gd",
            "--date=unix",
            "HEAD",
            "--",
        ]);
        let last = run(&mut c, b"").map(|r| text(&r.1)).unwrap_or_default();
        let last = last
            .split(['{', '}'])
            .nth(1)
            .and_then(|t| t.parse::<u64>().ok());
        let second = message
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        last.is_some_and(|last| last < second)
    }

    /// Both changes in one text, or `None` if they touch the same lines.
    pub(crate) fn merge(&self, now: &[u8], base: &[u8], new: &[u8]) -> Result<Option<Vec<u8>>> {
        for (name, bytes) in [("now", now), ("base", base), ("theirs", new)] {
            fs::write(self.files.own.join(name), bytes)?;
        }
        let mut c = git(&self.files.own);
        c.args(["merge-file", "-p", "now", "base", "theirs"]);
        let (ok, out, _) = run(&mut c, b"")?;
        for name in ["now", "base", "theirs"] {
            fs::remove_file(self.files.own.join(name))?;
        }
        Ok(ok.then_some(out))
    }

    /// Files that a person has told Git not to take as they are, and why: new ones that it ignores, and those that go through a filter, for example to be
    /// encrypted. `new`: whether Git has none yet.
    pub(crate) fn kept_out(
        &self,
        all: &BTreeMap<String, bool>,
    ) -> Result<BTreeMap<String, String>> {
        let (full, new): (Vec<String>, Vec<String>) = {
            let of = |p: &String| format!("{}{p}\0", self.files.prefix);
            let new = all.iter().filter(|(_, new)| **new);
            (
                all.keys().map(of).collect(),
                new.map(|(p, _)| of(p)).collect(),
            )
        };
        let mut out = BTreeMap::new();
        let mut note = |path: &str, why: String| {
            if let Some(p) = path.strip_prefix(&self.files.prefix) {
                out.insert(p.to_string(), why);
            }
        };
        let mut c = self.git();
        c.args(["check-attr", "-z", "--stdin", "filter"]);
        let said = text(&output(&mut c, full.concat().as_bytes())?);
        let said: Vec<&str> = said.split('\0').collect();
        for one in said.as_chunks::<3>().0 {
            if !matches!(one[2], "unspecified" | "unset") {
                note(
                    one[0],
                    format!(
                        "Git changes it with the filter {}, which only a person's commit does",
                        one[2]
                    ),
                );
            }
        }
        if !new.is_empty() {
            let mut c = self.git();
            // This one knows no literal names, and takes them as they are.
            c.env_remove("GIT_LITERAL_PATHSPECS").args([
                "check-ignore",
                "-z",
                "--stdin",
                "--no-index",
            ]);
            let (some, said, why) = run(&mut c, new.concat().as_bytes())?;
            if !some && !why.is_empty() {
                return Err(Error::Git(why));
            }
            for path in text(&said).split('\0').filter(|p| !p.is_empty()) {
                note(path, "the repository ignores it".into());
            }
        }
        Ok(out)
    }
    /// Which of these files can be run as programs.
    fn programs(&self, at: &str, paths: impl Iterator<Item = String>) -> Result<BTreeSet<String>> {
        let all = text(&self.entries(at, paths)?);
        let all = all.split('\0').filter(|l| l.starts_with("100755 "));
        Ok(all
            .filter_map(|l| Some(l.split_once('\t')?.1.into()))
            .collect())
    }
    /// How this commit has these files, for `update-index`.
    pub(crate) fn entries(&self, at: &str, paths: impl Iterator<Item = String>) -> Result<Vec<u8>> {
        let (paths, mut all): (Vec<_>, _) = (paths.collect(), Vec::new());
        // A command takes only so many at once.
        for some in paths.chunks(500) {
            let mut c = self.git();
            c.args(["ls-tree", "-z", "--full-tree", at, "--"])
                .args(some);
            all.extend(output(&mut c, b"")?);
        }
        Ok(all)
    }

    /// Whether the file in the checkout and the one that is staged are `known` ones. If not, a person is at work there.
    pub(crate) fn untouched(
        &self,
        objects: &mut Objects,
        known: &mut BTreeMap<String, Vec<Option<Vec<u8>>>>,
    ) -> Result<Vec<String>> {
        let mut staged = BTreeMap::<String, Vec<(String, String)>>::new();
        let paths: Vec<_> = known
            .keys()
            .map(|p| format!("{}{p}", self.files.prefix))
            .collect();
        for some in paths.chunks(500) {
            let mut c = self.git();
            let out = output(c.args(["ls-files", "-s", "-z", "--"]).args(some), b"")?;
            for entry in out.split(|b| *b == 0).filter(|e| !e.is_empty()) {
                let entry = text(entry);
                let (head, path) = entry.split_once('\t').unwrap_or_default();
                let mut head = head.split(' ').skip(1);
                let id = head.next().unwrap_or_default().to_string();
                let stage = head.next().unwrap_or_default().to_string();
                staged.entry(path.into()).or_default().push((id, stage));
            }
        }
        let mut busy = Vec::new();
        for ((path, known), full) in known.iter_mut().zip(&paths) {
            let in_index = match staged.get(full).map(Vec::as_slice) {
                None => known.contains(&None),
                Some([(id, stage)]) if stage == "0" => {
                    let it = objects.get(id)?.map(|o| o.1);
                    it.is_some() && known.contains(&it)
                }
                _ => false,
            };
            let file = read(&self.files.at(path))?;
            let is_left = || {
                let (left, now) = (self.left.get(full), file.as_ref());
                now.is_some_and(|b| left == Some(&crate::hash(b)))
            };
            if !in_index {
                busy.push(path.clone());
            } else if !known.contains(&file)
                && is_left()
                && (!staged.contains_key(full) || self.is_new(objects, full, file.as_deref())?)
            {
                known.push(file);
            } else if !known.contains(&file) {
                if self.is_same(objects, full, file.as_deref(), known)? {
                    known.push(file);
                } else {
                    busy.push(path.clone());
                }
            }
        }
        Ok(busy)
    }
    /// Whether Git never had this text of the file. One that it had was committed since it was left, and whoever put it back meant that.
    fn is_new(&self, objects: &mut Objects, full: &str, file: Option<&[u8]>) -> Result<bool> {
        let Some(file) = file else { return Ok(false) };
        let id = output(
            self.git().args(["hash-object", "--stdin", "--path", full]),
            file,
        )?;
        Ok(objects.get(text(&id).trim())?.is_none())
    }
    /// A checkout may hold a file in another form than Git, with other line ends for example.
    fn is_same(
        &self,
        objects: &mut Objects,
        full: &str,
        file: Option<&[u8]>,
        known: &[Option<Vec<u8>>],
    ) -> Result<bool> {
        let Some(file) = file else { return Ok(false) };
        let mut c = self.git();
        let id = output(c.args(["hash-object", "--stdin", "--path", full]), file)?;
        let it = objects.get(text(&id).trim())?.map(|o| o.1);
        Ok(it.is_some() && known.contains(&it))
    }

    /// Makes the commits, on no branch yet. Gives the last one and what the index needs to know of each file.
    pub(crate) fn make(&self, on: Option<&str>, all: &[Commit]) -> Result<(String, Vec<u8>)> {
        let (mut to, mut n) = (Vec::from(&b"feature done\n"[..]), 0);
        let owner = self.owner.lock().unwrap().clone();
        let owner = owner.as_deref();
        let named = if all.iter().any(|c| c.is_owners(owner)) {
            self.whom()?
        } else {
            None
        };
        let paths = all.iter().flat_map(|c| c.files.keys());
        let paths = paths.map(|p| format!("{}{p}", self.files.prefix));
        let runs = on
            .map(|on| self.programs(on, paths))
            .transpose()?
            .unwrap_or_default();
        let mode = |full: &str| {
            if runs.contains(full) {
                "100755"
            } else {
                "100644"
            }
        };
        let mut marks = BTreeMap::new();
        for c in all {
            for (path, bytes) in &c.files {
                marks.insert(path, bytes.as_ref().map(|_| n + 1));
                if let Some(b) = bytes {
                    n += 1;
                    to.extend(format!("blob\nmark :{n}\ndata {}\n", b.len()).bytes());
                    to.extend(b);
                    to.extend(format!("\nget-mark :{n}\n").bytes());
                }
            }
            let (message, at) = (c.message(), c.saves.iter().map(|s| s.at).max());
            let at = at.unwrap_or_default();
            let mut head = format!("commit {NEXT}\nmark :{}\n", 1_000_000_000);
            let (author, committer) = c.by(owner, named.as_ref());
            let _ = writeln!(head, "author {author} {at} +0000");
            let _ = writeln!(head, "committer {committer} {at} +0000");
            let _ = writeln!(head, "data {}\n{message}", message.len());
            to.extend(head.bytes());
            if std::ptr::eq(c, &raw const all[0]) {
                to.extend(
                    on.map(|on| format!("from {on}\n"))
                        .unwrap_or_default()
                        .bytes(),
                );
            }
            for (path, bytes) in &c.files {
                let full = format!("{}{path}", self.files.prefix);
                let name = quoted(&full);
                let what = match bytes {
                    Some(_) => format!(
                        "M {} :{} {name}\n",
                        mode(&full),
                        marks[path].unwrap_or_default()
                    ),
                    None => format!("D {name}\n"),
                };
                to.extend(what.bytes());
            }
            to.push(b'\n');
        }
        to.extend(b"get-mark :1000000000\n");
        // There the name would lock all branches, and after a crash nobody could tell whose lock that is. So Git forgets it before it writes it.
        if self.has_reftable()? {
            to.extend(format!("reset {NEXT}\n\n").bytes());
        }
        to.extend(b"done\n");
        let mut c = self.git();
        c.args(["fast-import", "--quiet", "--force", "--date-format=raw"]);
        // An id for each new file, in order, and one for the last commit.
        let made = text(&output(&mut c, &to)?);
        let made: Vec<&str> = made.lines().collect();
        let Some(last) = made.get(n).filter(|_| made.len() == n + 1) else {
            return Err(Error::Git("fast-import made no commit".into()));
        };
        let mut index = Vec::new();
        for (path, mark) in marks {
            let id = mark.and_then(|m| made.get(m - 1));
            let full = format!("{}{path}", self.files.prefix);
            let entry = match id {
                Some(id) => format!("{} {id}\t{full}\0", mode(&full)),
                None => format!("0 {}\t{full}\0", "0".repeat(last.len())),
            };
            index.extend(entry.bytes());
        }
        self.step("commits made, on no branch");
        Ok(((*last).into(), index))
    }

    /// The commits that were made on `was`, made again on what the branch is `now`, if that changed none of their files. Only folders that differ are
    /// read, so it takes milliseconds in a big repository too.
    pub(crate) fn on_newer(
        &self,
        was: Option<&str>,
        last: &str,
        now: Option<&str>,
        files: &BTreeMap<String, Option<Vec<u8>>>,
    ) -> Result<String> {
        let moved = || Error::Moved(self.branch.clone());
        let (Some(was), Some(now)) = (was, now) else {
            return Err(moved());
        };
        let mut c = self.git();
        let names = output(
            c.args(["diff-tree", "-r", "-z", "--name-only", was, now]),
            b"",
        )?;
        let ours = |p: &[u8]| {
            text(p)
                .strip_prefix(&self.files.prefix)
                .is_some_and(|p| files.contains_key(p))
        };
        if names.split(|b| *b == 0).any(ours) {
            return Err(moved());
        }
        let mut c = self.git();
        let range = format!("{was}..{last}");
        let all = output(
            c.args(["rev-list", "--reverse", "--first-parent", &range]),
            b"",
        )?;
        let (mut before, mut on) = (was.to_string(), now.to_string());
        for commit in text(&all).lines() {
            let mut c = self.git();
            c.args([
                "-c",
                "merge.renames=false",
                "-c",
                "merge.directoryRenames=false",
            ]);
            c.args(["merge-tree", "--write-tree", "--no-messages"]);
            let (ok, tree, _) = run(
                c.args([&format!("--merge-base={before}"), &on, commit]),
                b"",
            )?;
            if !ok {
                return Err(moved());
            }
            // Everything but these two lines stays as it is.
            let old = output(self.git().args(["cat-file", "commit", commit]), b"")?;
            let rest = old.splitn(3, |b| *b == b'\n').nth(2).unwrap_or_default();
            let head = format!("tree {}\nparent {on}\n", text(&tree).trim());
            let mut c = self.git();
            let new = output(
                c.args(["hash-object", "-t", "commit", "-w", "--stdin"]),
                &[head.as_bytes(), rest].concat(),
            )?;
            (before, on) = (commit.into(), text(&new).trim().into());
        }
        Ok(on)
    }

    /// Stages the entries and moves the branch from `from` to `new`, or to the same made again on newer commits if they left the files in `ours` alone.
    /// Gives where the branch is then.
    ///
    /// `git add` and `git commit` give up at once if the index is locked. So everything that takes time is done before: a new index beside the old one,
    /// and the branch's own lock, for which Git waits a moment. The index is locked to look whether anybody was quicker, and to swap both.
    pub(crate) fn swap(
        &self,
        entries: &[u8],
        from: Option<&str>,
        new: String,
        ours: Option<&BTreeMap<String, Option<Vec<u8>>>>,
    ) -> Result<String> {
        let done = self.swap_it(entries, from, new, ours);
        if self.has_reftable()? {
            // Our Git has let go of its lock by now. Whoever has it from here on isn't us.
            let _ = fs::remove_file(self.files.own.join("going"));
        }
        done
    }
    fn swap_it(
        &self,
        entries: &[u8],
        from: Option<&str>,
        new: String,
        ours: Option<&BTreeMap<String, Option<Vec<u8>>>>,
    ) -> Result<String> {
        const TRIES: usize = 100;
        // Whoever commits all the time is quicker again and again. Then he has to wait once.
        const POLITE: usize = 5;
        let (index, next) = (self.own.join("index"), self.files.own.join("index"));
        let as_it_is = || {
            let m = fs::metadata(&index).ok();
            m.map(|m| (m.ino(), m.len(), m.mtime(), m.mtime_nsec()))
        };
        let (mut was, mut new) = (from.map(String::from), new);
        for n in 0..TRIES {
            if n > 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
            self.wait_for_others()?;
            let before = self.next_index(entries, &index, &next)?;
            let mut lock = None;
            if n >= POLITE {
                lock = IndexLock::take(&next, &self.own)?;
                if lock.is_none() {
                    continue;
                }
            }
            let now = self.head()?;
            if now != was {
                let ours = ours.ok_or_else(|| Error::Moved(self.branch.clone()))?;
                new = self.on_newer(was.as_deref(), &new, now.as_deref(), ours)?;
                was = now;
            }
            // Git leaves what a person commits in memory for up to half a minute. Lost in a power cut, it would break the history below ours.
            let mut on_disk = self.on_disk.lock().unwrap();
            if was.is_some() && on_disk.0 != was {
                let now = SystemTime::now();
                let long_ago = now - LEFT_IN_MEMORY;
                let since = on_disk.1.map_or(long_ago, |t| t.max(long_ago));
                sync_objects(&self.shared.join("objects"), since, false)?;
                *on_disk = (was.clone(), Some(now - CLOCK));
            }
            let Some(branch) = self.lock_branch(was.as_deref(), &new)? else {
                continue;
            };
            self.step("the branch is locked");
            if lock.is_none() {
                lock = IndexLock::take(&next, &self.own)?;
            }
            let Some(lock) = lock else {
                continue;
            };
            self.step("the index is locked");
            if as_it_is() != before {
                continue;
            }
            match self.writes_a_message() {
                Some(true) => continue,
                // Whoever has nothing to commit again and again would hold up everybody.
                Some(false) if n < POLITE => continue,
                _ => {}
            }
            if self.in_the_middle()?.is_some() {
                return Err(Error::Moved("the checkout".into()));
            }
            // Taking a big file away takes milliseconds. While it's open, that waits.
            let old = fs::File::open(&index);
            // The branch goes last. An index older than the branch would look like a person's edit that takes the save back.
            fs::rename(&next, &index)?;
            self.step("staged");
            branch.go()?;
            self.step("on the branch");
            drop(lock);
            self.step("the index is free");
            drop(old);
            sync_dir(&self.own)?;
            if self.has_reftable()? {
                self.reftables().iter().try_for_each(|d| sync_dir(d))?;
            } else {
                let at = self.shared.join(&self.branch);
                sync_dir(at.parent().unwrap_or(&self.shared))?;
            }
            on_disk.0 = Some(new.clone());
            return Ok(new);
        }
        Err(Error::Git(format!(
            "another program keeps {} locked",
            self.branch
        )))
    }
    /// After a power cut, objects that a person's Git had just written can be empty. Git takes such a file for the object and wouldn't write it again, so
    /// they go before the first pass.
    pub(crate) fn after_a_start(&self) -> Result<()> {
        let mut on_disk = self.on_disk.lock().unwrap();
        if on_disk.1.is_none() {
            let now = SystemTime::now();
            sync_objects(&self.shared.join("objects"), now - LEFT_IN_MEMORY, true)?;
            on_disk.1 = Some(now - CLOCK);
        }
        Ok(())
    }
    /// Waits a moment for somebody else's Git. `git commit -a` keeps the index locked until its message is written, so a file that is changed in that
    /// time could still get into that commit.
    pub(crate) fn wait_for_others(&self) -> Result<()> {
        let is_locked = || self.own.join("index.lock").exists();
        for _ in 0..100 {
            if !is_locked() && self.writes_a_message().is_none() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if !is_locked() {
            return match self.writes_a_message() {
                Some(true) => Err(Error::Moved("the checkout".into())),
                _ => Ok(()),
            };
        }
        Err(Error::Git(
            "another program keeps Git's index locked".into(),
        ))
    }
    /// Makes `next` from `index`, and says what that was.
    fn next_index(
        &self,
        entries: &[u8],
        index: &Path,
        next: &Path,
    ) -> Result<Option<(u64, u64, i64, i64)>> {
        for old in [next.to_path_buf(), next.with_extension("lock")] {
            let _ = fs::remove_file(old);
        }
        let before = match fs::metadata(index) {
            Ok(m) => {
                fs::copy(index, next)?;
                // Git sees a file that was changed right after it was staged only if the index has the time it was written.
                fs::File::options()
                    .write(true)
                    .open(next)?
                    .set_modified(m.modified()?)?;
                Some((m.ino(), m.len(), m.mtime(), m.mtime_nsec()))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let mut c = self.git();
        c.env("GIT_INDEX_FILE", next)
            .args(["update-index", "-z", "--add", "--index-info"]);
        output(&mut c, entries)?;
        Ok(before)
    }
    /// The branch, locked by a Git that moves it from `from` to `new` when it's told to. `None` if it's elsewhere or somebody else has it.
    fn lock_branch(&self, from: Option<&str>, new: &str) -> Result<Option<Going>> {
        // A lock with this in it is ours. On the disk first, or after a power cut the lock could be there without it.
        let mut going = fs::File::create(self.files.own.join("going"))?;
        going.write_all(new.as_bytes())?;
        going.sync_all()?;
        let none = "0".repeat(new.len());
        let mut c = self.git();
        c.args(["update-ref", "-m", "gbrain: saves", "--stdin"]);
        let mut git = Going::start(&mut c)?;
        let from = from.unwrap_or(&none);
        let ready = git.ask(
            &format!("start\nupdate {} {new} {from}\nprepare\n", self.branch),
            2,
        );
        match ready {
            Ok(()) => Ok(Some(git)),
            Err(why) if crate::run::is_locked(&why) || why.contains("but expected") => Ok(None),
            Err(_) if self.head()?.as_deref().unwrap_or(&none) != from => Ok(None),
            Err(why) => Err(Error::Git(why)),
        }
    }
    /// Takes away the locks of a pass that was killed. Whoever calls this has made sure that no other pass is running.
    fn left_locks(&self) -> Result<()> {
        let at = |p: &Path| fs::metadata(p).ok().map(|m| (m.dev(), m.ino()));
        let lock = self.own.join("index.lock");
        // It's a second name of the new index: before the swap that is our own file, and afterwards the index.
        for ours in [self.files.own.join("index"), self.own.join("index")] {
            if at(&ours).is_some_and(|o| Some(o) == at(&lock)) {
                fs::remove_file(&lock)?;
            }
        }
        let branch = self.shared.join(format!("{}.lock", self.branch));
        let next = self.own.join(format!("{NEXT}.lock"));
        let going = fs::read(self.files.own.join("going")).unwrap_or_default();
        let is_ours = || {
            !going.is_empty()
                && fs::read(&branch).is_ok_and(|b| b.is_empty() || b.starts_with(&going))
        };
        // Its Git may have outlived it, and takes them away by itself. One that is still empty after that is from a Git that was killed, too.
        for _ in 0..10 {
            if is_ours() || next.exists() {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let _ = fs::remove_file(next);
        let is_ours = is_ours();
        // Git moves the branch, and only then lets go of HEAD. Killed in between, it leaves that lock alone and empty. A person who changes branches
        // writes the new one into it, and one who commits holds the branch too, or has moved it.
        let head = self.own.join("HEAD.lock");
        let moved = || -> Result<bool> {
            Ok(fs::metadata(&head).is_ok_and(|m| m.len() == 0)
                && !branch.exists()
                && !going.is_empty()
                && self.head()?.is_some_and(|h| h.as_bytes() == going))
        };
        let lock = same_lock(&head);
        if !is_ours && lock.is_some() && moved()? {
            std::thread::sleep(Duration::from_millis(200));
            if same_lock(&head) == lock && moved()? {
                let _ = fs::remove_file(&head);
            }
        }
        for lock in [head, branch] {
            if is_ours || is_old(&lock) {
                let _ = fs::remove_file(lock);
            }
        }
        if self.has_reftable()? {
            self.left_in_reftable(&text(&going))
        } else {
            Ok(())
        }
    }
    /// A reftable has one lock for all branches, and it's empty whoever took it. Ours is one from the moment in which a pass that didn't end wrote down where the
    /// branch is `going`, if the branch didn't get there since and nobody lets go of the lock. Others go when they're old.
    fn left_in_reftable(&self, going: &str) -> Result<()> {
        let when = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok();
        let began = when(&self.files.own.join("going"));
        // What puts the checkout back as it was locks the branch and leaves it where it is.
        let moved = when(&self.shared.join("reftable/tables.list")) >= began;
        for folder in self.reftables() {
            let lock = folder.join("tables.list.lock");
            let there = same_lock(&lock);
            let after = (began.zip(when(&lock))).and_then(|(b, l)| l.duration_since(b).ok());
            if after.is_some_and(|t| t < MOMENT)
                && !going.is_empty()
                && !(moved
                    && self
                        .head()?
                        .is_some_and(|h| h == going || self.is_part_of(going, &h)))
            {
                std::thread::sleep(Duration::from_millis(500));
                if same_lock(&lock) == there {
                    let _ = fs::remove_file(&lock);
                }
            }
            for one in fs::read_dir(&folder)? {
                let path = one?.path();
                if path.extension().is_some_and(|e| e == "lock") && is_old(&path) {
                    let _ = fs::remove_file(path);
                }
            }
        }
        Ok(())
    }

    /// Everything that is different from `since`, and the saves that came with it.
    pub fn changed(&self, since: Option<&str>, to: &str) -> Result<Changed> {
        const MOST: usize = 20_000;
        let mut anew = match since {
            None => true,
            // After a rebase it's in no branch and still there.
            Some(s) => !self.has(s)?,
        };
        let since = since.filter(|_| !anew);
        let (mut files, mut moved, mut had) = (Vec::new(), Vec::new(), BTreeMap::new());
        let mut odd = BTreeMap::new();
        if let Some(since) = since {
            let mut c = self.git();
            c.args(["diff-tree", "-r", "-z", "--raw", "-M90%", "--no-abbrev"])
                .args([since, to, "--", self.here()]);
            // The commit can be there without all that was in it.
            let (is_whole, out, _) = run(&mut c, b"")?;
            anew = !is_whole || out.iter().filter(|b| **b == 0).count() > 2 * MOST;
            let mut parts = out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text);
            let mut objects = self.objects()?;
            let mut short = |p: String, is_there: bool| {
                let p = p.strip_prefix(&self.files.prefix)?;
                if is_odd(p) {
                    odd.insert(p.to_string(), is_there);
                    return None;
                }
                Some(p.to_string())
            };
            // `:mode mode id id status`, then the path, or both paths if it was moved.
            while let Some(head) = parts.next() {
                let mut h = head.split(' ');
                let mode = h.nth(1).unwrap_or_default();
                let (was, id) = (h.next().unwrap_or_default(), h.next().unwrap_or_default());
                let is_moved = h.next().is_some_and(|how| how.starts_with('R'));
                let is_there = is_file(mode);
                let mut path = short(parts.next().unwrap_or_default(), is_there && !is_moved);
                if is_moved {
                    let from = path;
                    path = short(parts.next().unwrap_or_default(), is_there);
                    if let Some(from) = from {
                        files.push((from.clone(), None));
                        moved.extend(path.clone().map(|to| (from, to)));
                    }
                }
                if let Some(path) = path {
                    // Links and other repositories are no files of this one.
                    let bytes = (is_there && !anew).then(|| objects.blob(id));
                    let bytes = bytes.transpose()?;
                    if was.bytes().any(|b| b != b'0') {
                        had.insert(path.clone(), was.into());
                    }
                    files.push((path, bytes));
                }
            }
        }
        // A history that was written anew can have a save that both have in another commit than before.
        let after = since.filter(|s| self.is_part_of(s, to));
        let range = after.map_or(to.into(), |s| format!("{s}..{to}"));
        let saves = self.saves_in(&range)?;
        if anew {
            files.clear();
        }
        Ok(Changed {
            files,
            was: had,
            moved,
            saves,
            anew,
            odd,
        })
    }
    /// The saves that these commits name, the oldest first.
    fn saves_in(&self, range: &str) -> Result<Vec<InGit>> {
        let format = format!("--format=%x00%H%n%(trailers:key={SAVE},valueonly,unfold)");
        let mut c = self.git();
        let log = output(
            c.args(["log", "--reverse", "--topo-order", &format, range]),
            b"",
        )?;
        let mut saves = Vec::new();
        for one in text(&log).split('\0') {
            let (commit, lines) = one.split_once('\n').unwrap_or_default();
            saves.extend(lines.lines().filter_map(|l| {
                let mut words = l.split_whitespace();
                Some(InGit {
                    id: words.next()?.into(),
                    asked: words.next()?.into(),
                    commit: commit.into(),
                })
            }));
        }
        Ok(saves)
    }
    /// The saves that `to` has and `since` doesn't. All that `to` has, if Git doesn't know `since` any more.
    pub fn saves_since(&self, since: &str, to: &str) -> Result<Vec<InGit>> {
        self.saves_in(&format!("{since}..{to}")).or_else(|_| self.saves_in(to))
    }
    /// Who made what came after `since`, and up to which commit, in order. One entry for as many commits in a row as somebody made.
    pub fn runs(&self, since: &str, to: &str) -> Result<Vec<(String, By)>> {
        if !self.is_part_of(since, to) {
            // A `git reset` leaves saves out. If all of them are still named, as after a rebase, what they said should be there too.
            let (left, now) = (
                self.saves_in(&format!("{to}..{since}")),
                self.saves_in(&format!("{since}..{to}")),
            );
            let is_there = |s: &InGit| now.iter().flatten().any(|n| n.id == s.id);
            let all = left.iter().flatten().all(is_there);
            let by = if all { By::Others } else { By::Revert };
            return Ok(vec![(to.into(), by)]);
        }
        let format = format!("--format=%x00%H%n%(trailers:key={SAVE},valueonly,unfold)%x01%B");
        let mut c = self.git();
        c.args([
            "log",
            "--reverse",
            "--first-parent",
            &format,
            &format!("{since}..{to}"),
        ]);
        let mut all: Vec<(String, By)> = Vec::new();
        // Without `since` nobody can say.
        let (is_there, out, _) = run(&mut c, b"")?;
        let out = if is_there { &out[..] } else { b"" };
        for one in text(out).split('\0').skip(1) {
            let (head, message) = one.split_once('\u{1}').unwrap_or_default();
            let (commit, saves) = head.split_once('\n').unwrap_or_default();
            let by = if !saves.trim().is_empty() {
                By::Gbrain
            } else if message.contains("\nThis reverts commit ") {
                By::Revert
            } else {
                By::Others
            };
            match all.last_mut().filter(|l| l.1 == by) {
                Some(l) => l.0 = commit.into(),
                None => all.push((commit.into(), by)),
            }
        }
        // The last one is where the caller wants to be, whatever the way there.
        match all.last_mut() {
            Some(l) => l.0 = to.into(),
            None => all.push((to.into(), By::Others)),
        }
        Ok(all)
    }
    /// If a Git command took commits out of the branch that it had never seen: what the branch has of `at` now. `git rebase --abort`, `git stash` and
    /// `git reset` look where the branch is first, and put it back there later, whatever was committed in between.
    pub fn left_unseen(&self, at: &str, to: &str) -> Result<Option<String>> {
        if self.is_part_of(at, to) {
            return Ok(None);
        }
        let mut c = self.git();
        c.args(["reflog", "show", "-n", "1000", "--format=%H%x09%gs"])
            .args([&self.branch, "--"]);
        let log = text(&run(&mut c, b"")?.1);
        let all: Vec<_> = log.lines().filter_map(|l| l.split_once('\t')).collect();
        let Some(end) = all.iter().position(|e| e.0 == at) else {
            return Ok(None);
        };
        let is_unseen = |e: &[(&str, &str)]| {
            let why = e[0].1;
            (why.starts_with("rebase (abort)") || why == "reset: moving to HEAD")
                && !self.is_part_of(e[1].0, e[0].0)
        };
        if !all[..=end].windows(2).any(is_unseen) {
            return Ok(None);
        }
        let (is_there, base, _) = run(self.git().args(["merge-base", at, to]), b"")?;
        Ok(is_there.then(|| text(&base).trim().into()))
    }
    /// Every new name that a commit gave to a file, up to this one: from there, to here. The oldest first.
    pub fn renames(&self, to: &str) -> Result<Vec<(String, String)>> {
        let mut c = self.git();
        c.args(["log", "--reverse", "--topo-order", "--raw", "-z", "-M"])
            .args(["--no-abbrev", "--diff-filter=R", "--format=%H", to, "--"])
            .arg(self.here());
        let all = differences(&output(&mut c, b"")?);
        let short = |p: &str| p.strip_prefix(&self.files.prefix).map(String::from);
        let all = all
            .iter()
            .filter_map(|d| Some((short(&d.from)?, short(&d.to)?)));
        Ok(all.collect())
    }
    /// When each file was first and last changed, by the commits after `since` or by all of them. Read as Git says it, because there can be very many.
    pub fn times(&self, since: Option<&str>, to: &str) -> Result<Times> {
        let after = since.filter(|s| self.is_part_of(s, to));
        let mut c = self.git();
        // Somebody's settings for his own `git log` don't count here.
        c.args(["-c", "log.showRoot=true", "-c", "log.follow=false", "log"])
            .args(["--no-show-signature", "--no-color", "--reverse"])
            .args(["--topo-order", "--name-status", "-z", "-M"])
            .args(["--format=%x01%ct"])
            .arg(after.map_or(to.into(), |s| format!("{s}..{to}")))
            .args(["--", self.here()]);
        let mut all = Times::default();
        let (mut now, mut how, mut from) = (0, String::new(), None);
        crate::run::parts(&mut c, |part| {
            let part = text(part);
            if how.is_empty() {
                match part.trim_start().strip_prefix('\u{1}') {
                    Some(at) => {
                        now = at.trim().parse().unwrap_or(0);
                        all.newest = all.newest.max(now);
                    }
                    None => how = part.trim().into(),
                }
                return;
            }
            if how.starts_with(['R', 'C']) && from.is_none() {
                from = Some(part);
                return;
            }
            let moved = from.take().filter(|_| how.starts_with('R'));
            how.clear();
            let short = |p: &str| p.strip_prefix(&self.files.prefix).map(String::from);
            let was = moved.and_then(|p| all.files.remove(&short(&p)?));
            if let Some(path) = short(&part).filter(|_| now != 0) {
                let its = all.files.entry(path).or_insert(was.unwrap_or((now, now)));
                *its = (its.0.min(now), its.1.max(now));
            }
        })?;
        Ok(all)
    }
    /// Whether the history of `to` has this commit.
    pub fn is_part_of(&self, commit: &str, to: &str) -> bool {
        let mut c = self.git();
        c.args(["merge-base", "--is-ancestor", commit, to]);
        run(&mut c, b"").is_ok_and(|r| r.0)
    }
    /// Whether this commit is there, or was once the newest one here. Then it was taken out, or a power cut has damaged it.
    pub fn has_had(&self, commit: &str) -> Result<bool> {
        if self.has(commit)? {
            return Ok(true);
        }
        // Asked now: another repository can have been put here since this one was opened.
        let log = format!("logs/{}", self.branch);
        let log = line(self.git().args(["rev-parse", "--path-format=absolute", "--git-path", &log]))?;
        let log = match fs::read(log) {
            Ok(log) => log,
            // Where refs aren't files.
            Err(_) => run(self.git().args(["log", "-g", "--format=%H", &self.branch, "--"]), b"")?.1,
        };
        Ok(log.windows(commit.len()).any(|w| w == commit.as_bytes()))
    }
    /// Whether this commit is there and whole.
    pub(crate) fn has(&self, commit: &str) -> Result<bool> {
        Ok(run(self.git().args(["cat-file", "commit", commit]), b"")?.0)
    }
    /// Texts by their ids. `None` if there is none any more.
    pub fn blobs(&self, ids: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        let mut objects = self.objects()?;
        ids.iter()
            .map(|id| Ok(objects.get(id)?.map(|o| o.1)))
            .collect()
    }
    /// Where `git push` sends the branch: its upstream. Or what's missing for that.
    pub fn upstream(&self) -> Result<std::result::Result<Remote, String>> {
        let short = self.branch.trim_start_matches("refs/heads/");
        let of = |what: &str| -> Result<String> {
            let mut c = self.git();
            c.args(["config", "--get", &format!("branch.{short}.{what}")]);
            Ok(text(&run(&mut c, b"")?.1).trim().to_string())
        };
        let (name, branch) = (of("remote")?, of("merge")?);
        if branch.is_empty() {
            let first = self.remotes()?.into_iter().next();
            return Ok(Err(match first {
                None => "the repository has no remote. `git remote add origin <url>` and `git push -u origin <branch>` set one".into(),
                Some(name) => format!("{short} has no upstream branch. `git push -u {name} {short}` sets one"),
            }));
        }
        self.named(&name).map(|r| r.map(|r| Remote { branch, ..r }))
    }
    /// The branch of the same name there.
    pub fn named(&self, name: &str) -> Result<std::result::Result<Remote, String>> {
        Ok(if self.remotes()?.iter().any(|r| r == name) {
            Ok(Remote {
                name: name.into(),
                branch: self.branch.clone(),
            })
        } else {
            Err(format!("the repository has no remote called {name:?}"))
        })
    }
    pub fn remotes(&self) -> Result<Vec<String>> {
        let all = text(&output(self.git().arg("remote"), b"")?);
        Ok(all.lines().map(Into::into).collect())
    }
    /// Hooks that `git commit` would run and a pass doesn't.
    pub fn skipped_hooks(&self) -> Result<Vec<String>> {
        let mut c = crate::run::with_hooks(&self.files.top);
        let at = self
            .files
            .top
            .join(line(c.args(["rev-parse", "--git-path", "hooks"]))?);
        let all = [
            "pre-commit",
            "prepare-commit-msg",
            "commit-msg",
            "post-commit",
        ];
        let runs = |name: &&str| {
            fs::metadata(at.join(name))
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        };
        Ok(all.into_iter().filter(runs).map(Into::into).collect())
    }

    fn here(&self) -> &str {
        if self.files.prefix.is_empty() {
            "."
        } else {
            &self.files.prefix
        }
    }

    /// Its files in this commit, one at a time.
    pub fn files_of(&self, commit: &str) -> Result<FilesOf> {
        Ok(FilesOf {
            objects: self.objects()?,
            commit: commit.into(),
            under: self.files.prefix.clone(),
        })
    }
    /// How much its texts take on the disk.
    pub fn taken(&self) -> Result<u64> {
        let all = output(self.git().args(["count-objects", "-v"]), b"")?;
        let all = text(&all);
        let of = |name: &str| {
            all.lines()
                .find_map(|l| l.strip_prefix(name)?.parse::<u64>().ok())
        };
        Ok((of("size: ").unwrap_or(0) + of("size-pack: ").unwrap_or(0)) << 10)
    }
    /// Without the texts that no file of the newest commit has. Only for a repository that nobody uses meanwhile.
    pub fn forget_others(&self) -> Result<()> {
        let alone = crate::made::alone(&self.files.top)?;
        for how in [
            &["reflog", "expire", "--expire=now", "--all"][..],
            &["repack", "-a", "-d", "-l", "--quiet"],
            &["prune", "--expire=now"],
        ] {
            crate::made::held(self.git().args(how), &alone)?;
        }
        Ok(())
    }

    /// Every file of the source in this commit, in the order of their paths, some at a time. They don't have to fit into memory together. Gives the
    /// names that aren't UTF-8. Those files are left out.
    pub fn each_file<E: From<Error>>(
        &self,
        commit: &str,
        mut some: impl FnMut(Vec<(String, Vec<u8>)>) -> std::result::Result<(), E>,
    ) -> std::result::Result<Vec<String>, E> {
        const MOST: usize = 16 << 20;
        let mut c = self.git();
        c.args(["ls-tree", "-r", "-z", "--full-tree", commit])
            .args((!self.files.prefix.is_empty()).then_some(&self.files.prefix));
        let out = output(&mut c, b"")?;
        let mut objects = self.objects()?;
        let (mut all, mut size, mut odd) = (Vec::new(), 0, Vec::new());
        for one in out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text) {
            // `mode kind id<tab>path`
            let (h, path) = one.split_once('\t').unwrap_or_default();
            let mut h = h.split(' ');
            let (mode, id) = (h.next().unwrap_or_default(), h.nth(1).unwrap_or_default());
            let path = path.strip_prefix(&self.files.prefix);
            let Some(path) = path.filter(|_| is_file(mode)) else {
                continue;
            };
            if is_odd(path) {
                odd.push(path.into());
                continue;
            }
            let bytes = objects.blob(id)?;
            size += bytes.len();
            all.push((path.to_string(), bytes));
            if size > MOST || all.len() == 1_000 {
                some(std::mem::take(&mut all))?;
                size = 0;
            }
        }
        if !all.is_empty() {
            some(all)?;
        }
        Ok(odd)
    }
    /// The texts that are in the repository and in no file of this commit, by their ids.
    pub fn others(&self, commit: &str) -> Result<Vec<String>> {
        let mut c = self.git();
        c.args(["ls-tree", "-r", "-z", "--full-tree", commit]);
        let there = output(&mut c, b"")?;
        let there = there.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text);
        let there: BTreeSet<String> = there
            .filter_map(|l| Some(l.split('\t').next()?.rsplit(' ').next()?.to_string()))
            .collect();
        let mut c = self.git();
        c.args(["cat-file", "--batch-all-objects", "--unordered"])
            .arg("--batch-check=%(objecttype) %(objectname)");
        let all = output(&mut c, b"")?;
        let all = text(&all);
        let texts = all.lines().filter_map(|l| l.strip_prefix("blob "));
        Ok(texts
            .filter(|id| !there.contains(*id))
            .map(Into::into)
            .collect())
    }
    /// These files in this commit.
    pub fn read_all(&self, commit: &str, paths: &[String]) -> Result<Vec<Option<Vec<u8>>>> {
        let mut objects = self.objects()?;
        let one = |p: &String| match self.read_in(&mut objects, commit, p) {
            Err(Error::NotAFile(_)) => Ok(None),
            other => other,
        };
        paths.iter().map(one).collect()
    }
    /// All that a file ever said up to this commit, also under the names it had before, with the name it had then. A copy of it is another file.
    /// `was`: whether it had this name once. Git doesn't notice a new name if the text is new too.
    pub fn versions(
        &self,
        commit: &str,
        path: &str,
        was: impl Fn(&str) -> bool,
    ) -> Result<Vec<(String, Vec<u8>)>> {
        let mut all = BTreeSet::new();
        let mut asked = BTreeSet::new();
        let mut names = vec![(commit.to_string(), format!("{}{path}", self.files.prefix))];
        while let Some((commit, name)) = names.pop() {
            if !asked.insert((commit.clone(), name.clone())) {
                continue;
            }
            let mut c = self.git();
            c.args(["log", "-m", "--raw", "-z", "--no-abbrev", "--no-renames"])
                .args(["--full-history", "--format=%H", &commit, "--", &name]);
            let mut made = String::new();
            for d in differences(&output(&mut c, b"")?) {
                for id in [&d.was, &d.id] {
                    if d.mode != "160000" && id.bytes().any(|b| b != b'0') {
                        all.insert((name.clone(), id.clone()));
                    }
                }
                if d.how == "A" {
                    made += &format!("{}\n", d.commit);
                }
            }
            if made.is_empty() {
                continue;
            }
            // It may have had another name before.
            let mut c = self.git();
            c.args(["diff-tree", "--stdin", "-m", "-r", "-M", "--raw", "-z"])
                .args(["--no-abbrev", "--diff-filter=RD"]);
            for d in differences(&output(&mut c, made.as_bytes())?) {
                let is_it = || (d.from.strip_prefix(&self.files.prefix)).is_some_and(&was);
                if if d.how == "D" { is_it() } else { d.to == name } {
                    names.push((d.commit, d.from));
                }
            }
        }
        let mut objects = self.objects()?;
        let mut out = Vec::new();
        for (name, id) in all {
            if let Some(name) = name.strip_prefix(&self.files.prefix) {
                out.extend(objects.get(&id)?.map(|o| (name.to_string(), o.1)));
            }
        }
        Ok(out)
    }
    /// What a file last said before it was deleted, up to this commit.
    pub fn last(&self, commit: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let Some(gone) = self.gone(commit, path)? else {
            return Ok(None);
        };
        Ok(self
            .read_all(&format!("{gone}^"), &[path.into()])?
            .remove(0))
    }
    /// The commit that took a file away last, up to this one.
    pub fn gone(&self, commit: &str, path: &str) -> Result<Option<String>> {
        let mut c = self.git();
        let whole = format!("{}{path}", self.files.prefix);
        c.args([
            "log",
            "-1",
            "--diff-filter=D",
            "--format=%H",
            commit,
            "--",
            &whole,
        ]);
        Ok(Some(line(&mut c)?).filter(|gone| !gone.is_empty()))
    }
    /// What a commit says of itself: its saves, and why each was made.
    pub fn message(&self, commit: &str) -> Result<String> {
        line(self.git().args(["show", "-s", "--format=%B", commit]))
    }
    /// The new name that this commit gave to a file, if it did. Less alike, `changed` takes them for two files as well.
    pub fn renamed(&self, commit: &str, path: &str) -> Result<Option<String>> {
        let mut c = self.git();
        c.args(["diff-tree", "--stdin", "-m", "-r", "-M90%", "--raw", "-z"])
            .args(["--no-abbrev", "--diff-filter=R"]);
        let all = differences(&output(&mut c, format!("{commit}\n").as_bytes())?);
        let whole = format!("{}{path}", self.files.prefix);
        let to = all.into_iter().find(|d| d.from == whole).map(|d| d.to);
        Ok(to.and_then(|to| to.strip_prefix(&self.files.prefix).map(String::from)))
    }

    /// Whether the remote had this commit when it was last asked.
    pub fn has_pushed(&self, remote: &Remote, commit: &str) -> Result<bool> {
        let mut c = self.git();
        c.args(["merge-base", "--is-ancestor", commit, &remote.seen()]);
        Ok(run(&mut c, b"")?.0)
    }
    /// Packs what Git has kept loose, once that's a lot. Each commit to a big folder writes the folder's whole list again.
    pub fn tidy(&self) -> Result<bool> {
        const MOST: u64 = 256 << 10;
        let mut c = self.git();
        let all = output(c.args(["count-objects", "-v"]), b"")?;
        let all = text(&all);
        let of = |name: &str| -> u64 {
            let n = all
                .lines()
                .find_map(|l| l.strip_prefix(name)?.strip_prefix(": "));
            n.and_then(|n| n.parse().ok()).unwrap_or(0)
        };
        if of("size") < MOST && of("packs") < 100 {
            return Ok(false);
        }
        let mut c = self.git();
        output(
            c.args(["repack", "-d", "-l", "--geometric=2", "--quiet"]),
            b"",
        )?;
        Ok(true)
    }

    /// The entries the index and the checkout need, to go from one commit to another. `None` if one of them isn't a plain file.
    #[allow(clippy::type_complexity)]
    fn between(
        &self,
        from: Option<&str>,
        to: &str,
    ) -> Result<Option<(BTreeMap<String, (bool, Option<Vec<u8>>)>, Vec<u8>)>> {
        let mut c = self.git();
        let empty = output(
            self.git().args(["hash-object", "-t", "tree", "--stdin"]),
            b"",
        )?;
        let empty = text(&empty).trim().to_string();
        c.args([
            "diff-tree",
            "-r",
            "-z",
            "--raw",
            "--no-renames",
            "--no-abbrev",
        ]);
        let out = output(c.args([from.unwrap_or(&empty), to]), b"")?;
        let mut parts = out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text);
        let (mut files, mut index, mut objects) = (BTreeMap::new(), Vec::new(), self.objects()?);
        while let (Some(head), Some(path)) = (parts.next(), parts.next()) {
            let head: Vec<&str> = head.trim_start_matches(':').split(' ').collect();
            let [was, mode, _, id, _] = head[..] else {
                return Err(Error::Git(format!("diff-tree said {head:?}")));
            };
            let plain = |m| matches!(m, "000000" | "100644" | "100755");
            if !plain(was) || !plain(mode) || is_odd(&path) {
                return Ok(None);
            }
            let bytes = match mode {
                "000000" => None,
                _ => Some(
                    objects
                        .get(id)?
                        .ok_or_else(|| Error::Git(format!("object {id} is missing")))?
                        .1,
                ),
            };
            let mode = if bytes.is_none() { "0" } else { mode };
            index.extend(format!("{mode} {id}\t{path}\0").bytes());
            files.insert(path, (mode == "100755", bytes));
        }
        Ok(Some((files, index)))
    }

    /// The commit that a ref is at.
    fn at(&self, name: &str) -> Result<Option<String>> {
        let mut c = self.git();
        let (ok, out, _) = run(c.args(["rev-parse", "--verify", "--quiet", name]), b"")?;
        Ok(ok.then(|| text(&out).trim().to_string()))
    }
    /// Commits that the remote's branch was at: what this crate has noted, what `also` knows, and what the person's own `git fetch` and `git push` noted.
    fn held(&self, remote: &Remote) -> Result<Vec<String>> {
        let short = remote.branch.trim_start_matches("refs/heads/");
        let (had, seen) = (self.at(&remote.had())?, self.at(&remote.seen())?);
        let is_known = self.at(&remote.unknown())?.is_none();
        if let (None, Some(seen), true) = (&had, &seen, is_known) {
            output(self.git().args(["update-ref", &remote.had(), seen]), b"")?;
        }
        let theirs = format!("refs/remotes/{}/{short}", remote.name);
        let log = format!("logs/{theirs}");
        let log = line(self.git().args(["rev-parse", "--path-format=absolute", "--git-path", &log]))?;
        // All of it: a page can be taken out of a remote years after it came there.
        let logged = match fs::read(log) {
            Ok(log) => text(&log).lines().flat_map(|l| l.split(' ').take(2).map(String::from)).collect(),
            // Where refs aren't files.
            Err(_) => {
                let mut c = self.git();
                let (_, all, _) = run(c.args(["log", "-g", "--format=%H", &theirs, "--"]), b"")?;
                text(&all).lines().map(String::from).collect::<Vec<_>>()
            }
        };
        let mut all: BTreeSet<String> = logged.into_iter().collect();
        all.extend([had, seen, self.at(&theirs)?].into_iter().flatten());
        all.extend(self.also.iter().cloned());
        let is_commit = |c: &String| {
            c.len() >= 40 && c.bytes().all(|b| b.is_ascii_hexdigit()) && c.bytes().any(|b| b != b'0')
        };
        Ok(all.into_iter().filter(is_commit).collect())
    }
    /// Why nothing may be sent or taken in: the remote had commits that this branch still has, and doesn't have them any more. Somebody took them out
    /// there, and a merge or a push would bring them back. `there` is where its branch is now.
    fn replaced(
        &self,
        remote: &Remote,
        held: &[String],
        there: Option<&str>,
        head: &str,
    ) -> Result<Option<String>> {
        let short = remote.branch.trim_start_matches("refs/heads/");
        let (name, at) = (format!("{}/{short}", remote.name), self.files.top.display());
        let ours = self.branch.trim_start_matches("refs/heads/");
        let both = format!(
            "run this in {at}: git switch {ours} && git pull --no-rebase {from} {to} && git push {from} {}:{to}",
            self.branch, from = remote.name, to = remote.branch
        );
        let commits = |out: Vec<u8>| -> Vec<String> { text(&out).lines().map(String::from).collect() };
        let unknown = self.at(&remote.unknown())?;
        let Some(there) = there else {
            let count = |without: String| -> Result<String> {
                let mut c = self.git();
                let n = output(c.args(["rev-list", "--count", "--ignore-missing", "--stdin"]), format!("{head}\n{without}").as_bytes())?;
                Ok(text(&n).trim().to_string())
            };
            let without = held.iter().chain(&unknown).map(|c| format!("^{c}\n")).collect();
            let any = count(String::new())? != count(without)?;
            return Ok(any.then(|| format!(
                "remote_replaced: {name} was there and is gone, so nothing is sent: that could bring back what somebody took out. Saves go on in {at}. If the branch should be there again, run this once in {at}: git push {} {head}:{}",
                remote.name, remote.branch
            )));
        };
        let mut c = self.git();
        let only_here = output(c.args(["rev-list", "--topo-order", head, &format!("^{there}")]), b"")?;
        let only_here = commits(only_here);
        if only_here.is_empty() {
            if unknown.is_some() {
                output(self.git().args(["update-ref", "-d", &remote.unknown()]), b"")?;
            }
            return Ok(None);
        }
        // Somebody has settled it once the remote has what was here, or it isn't here any more.
        let is_open = match &unknown {
            Some(was) => self.is_part_of(was, head) && !self.is_part_of(was, there),
            None => held.is_empty(),
        };
        if is_open {
            if unknown.is_none() {
                output(self.git().args(["update-ref", &remote.unknown(), head]), b"")?;
            }
            return Ok(Some(format!(
                "remote_unknown: {name} doesn't have all commits of {at}, and gbrain doesn't know what it had before. So it can't tell whether somebody took commits out there, and sends and takes in nothing. Saves go on here. If the commits of both should be there, {both}"
            )));
        }
        if unknown.is_some() {
            output(self.git().args(["update-ref", "-d", &remote.unknown()]), b"")?;
        }
        let mut c = self.git();
        c.args(["rev-list", "--ignore-missing", "--stdin"]);
        let old = output(&mut c, format!("^{there}\n{}\n", held.join("\n")).as_bytes())?;
        let old: BTreeSet<String> = commits(old).into_iter().collect();
        let Some(last) = only_here.iter().find(|c| old.contains(*c)) else {
            return Ok(None);
        };
        output(self.git().args(["update-ref", &remote.had(), last]), b"")?;
        let mut c = self.git();
        let since = output(c.args(["rev-list", head, &format!("^{last}"), &format!("^{there}")]), b"")?;
        let since = commits(since);
        let how = if since.iter().any(|c| old.contains(c)) {
            format!("bring the branch to {there} yourself, with what was saved here since")
        } else {
            format!("run this in {at}: git rebase --onto {there} {last} {ours}. It keeps the {} commits made here since", since.len())
        };
        Ok(Some(format!(
            "remote_replaced: the history of {name} was replaced: it doesn't have the commit {last} any more, and {at} still does. Sending or merging would bring back what somebody took out there, so gbrain does neither. Saves go on here, and nothing is lost. Ask the owner first. To take over the new history, {how}. Or, if what was taken out should be there again, {both}"
        )))
    }
    /// The same from what is noted here, without asking the remote.
    pub fn was_replaced(&self, remote: &Remote) -> Result<Option<String>> {
        let (Some(there), Some(head)) = (self.at(&remote.seen())?, self.head()?) else {
            return Ok(None);
        };
        self.replaced(remote, &self.held(remote)?, Some(&there), &head)
    }

    /// Sends the branch to `remote`, and takes in what is new there. Both sides' commits stay. Where both changed the same lines, nothing is sent
    /// and nothing changes here, until somebody has merged them. The repository's `pre-push` hook can refuse it.
    pub fn push(&self, remote: &Remote) -> Result<Pushed> {
        let short = remote.branch.trim_start_matches("refs/heads/");
        let (name, theirs) = (&*remote.name, remote.seen());
        let lock = self.own.join(format!("{theirs}.lock"));
        if is_old(&lock) {
            fs::remove_file(lock)?;
        }
        for _ in 0..5 {
            let Some(head) = self.head()? else {
                return Ok(Pushed::Nothing);
            };
            let held = self.held(remote)?;
            let there = self.fetch(remote)?;
            if let Some(why) = self.replaced(remote, &held, there.as_deref(), &head)? {
                return Ok(Pushed::Waits(why));
            }
            if let Some(there) = &there {
                output(self.git().args(["update-ref", &remote.had(), there]), b"")?;
                if *there == head {
                    return Ok(Pushed::Done(head));
                }
                if !self.is_part_of(there, &head) {
                    match self.take_in(&head, there, &format!("{name}/{short}")) {
                        Ok(None) => {}
                        Ok(Some(waits)) => return Ok(waits),
                        Err(Error::Moved(_)) => {}
                        Err(e) => return Err(e),
                    }
                    continue;
                }
            }
            let mut c = crate::run::with_hooks(&self.files.top);
            let spec = format!("{head}:{}", remote.branch);
            // Only if it's still where it was a moment ago.
            let from = format!("--force-with-lease={}:{}", remote.branch, there.unwrap_or_default());
            c.args(["-c", "core.logAllRefUpdates=true", "push", "--porcelain", &from, name, &spec]);
            let (ok, said, why) = run(&mut c, b"")?;
            if ok {
                for name in [&remote.had(), &theirs] {
                    output(self.git().args(["update-ref", name, &head]), b"")?;
                }
                return Ok(Pushed::Done(head));
            }
            let said = text(&said);
            let refused = said.lines().find(|l| l.starts_with('!'));
            if !refused.is_some_and(|l| l.contains("[rejected]")) {
                return Err(Error::Git(if why.is_empty() { said } else { why }));
            }
        }
        Ok(Pushed::Waits(
            "others push faster than this checkout can follow".into(),
        ))
    }

    /// The commit that the remote's branch is at. `None` if it has no such branch.
    fn fetch(&self, remote: &Remote) -> Result<Option<String>> {
        let theirs = remote.seen();
        let mut c = self.git();
        c.args(["-c", "core.logAllRefUpdates=true", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head"]);
        c.args([&remote.name, &format!("+{}:{theirs}", remote.branch)]);
        let (ok, _, why) = run(&mut c, b"")?;
        if !ok && !why.contains("couldn't find remote ref") {
            return Err(Error::Git(why));
        }
        let there = ok.then(|| line(self.git().args(["rev-parse", "--verify", &theirs])));
        there.transpose()
    }

    /// Takes in what is new in `remote`, as `push` does, and sends nothing.
    pub fn pull(&self, remote: &Remote) -> Result<Pushed> {
        let short = remote.branch.trim_start_matches("refs/heads/");
        let name = format!("{}/{short}", remote.name);
        for _ in 0..5 {
            let held = self.held(remote)?;
            let (Some(head), Some(there)) = (self.head()?, self.fetch(remote)?) else {
                return Ok(Pushed::Nothing);
            };
            if let Some(why) = self.replaced(remote, &held, Some(&there), &head)? {
                return Ok(Pushed::Waits(why));
            }
            output(self.git().args(["update-ref", &remote.had(), &there]), b"")?;
            if self.is_part_of(&there, &head) {
                return Ok(Pushed::Done(head));
            }
            match self.take_in(&head, &there, &name) {
                Ok(None) | Err(Error::Moved(_)) => {}
                Ok(Some(waits)) => return Ok(waits),
                Err(e) => return Err(e),
            }
        }
        Ok(Pushed::Waits(
            "somebody commits here faster than this can follow".into(),
        ))
    }

    /// The source's files that are different, and whether each was and is there. The files don't have to fit into memory for that.
    pub fn names_between(&self, since: Option<&str>, to: &str) -> Result<Vec<(String, bool, bool)>> {
        let since = since.filter(|s| self.has(s).unwrap_or(false));
        let mut c = self.git();
        if let Some(since) = since {
            c.args(["diff-tree", "-r", "-z", "--name-status", "--no-renames", since, to]);
        } else {
            c.args(["ls-tree", "-r", "-z", "--name-only", "--full-tree", to]);
        }
        let out = output(c.args(["--", self.here()]), b"")?;
        let mut parts = out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text);
        let mut all = Vec::new();
        while let Some(how) = parts.next() {
            let (path, how) = match since {
                Some(_) => (parts.next().unwrap_or_default(), how),
                None => (how, "A".into()),
            };
            if let Some(path) = path.strip_prefix(&self.files.prefix) {
                all.push((path.to_string(), how != "A", how != "D"));
            }
        }
        Ok(all)
    }

    /// The source's files that a save took away after `since`, also one of another brain that came with a merge. If more than one commit took a file
    /// away, the newest counts.
    pub fn taken_by_saves(&self, since: &str, to: &str) -> Result<BTreeSet<String>> {
        // No path starts with a slash.
        let format = format!("--format=/%(trailers:key={SAVE},valueonly,unfold)");
        let mut c = self.git();
        c.args(["-c", "log.follow=false", "log", "--no-show-signature", "--no-diff-merges", "--topo-order", "-z", "--name-only", "--no-renames", "--diff-filter=D", &format, &format!("{since}..{to}"), "--", self.here()]);
        let (mut seen, mut taken, mut is_save) = (BTreeSet::new(), BTreeSet::new(), false);
        let mut is_first = false;
        for part in text(&output(&mut c, b"")?).split('\0') {
            if let Some(saves) = part.strip_prefix('/') {
                (is_save, is_first) = (!saves.trim().is_empty(), true);
                continue;
            }
            // An empty line comes before the first one.
            let part = if std::mem::take(&mut is_first) { part.strip_prefix('\n').unwrap_or(part) } else { part };
            let path = part.strip_prefix(&self.files.prefix).filter(|p| !p.is_empty());
            if path.is_some_and(|p| seen.insert(p.to_string()) && is_save) {
                taken.extend(path.map(String::from));
            }
        }
        Ok(taken)
    }

    /// Merges a commit into the branch and the checkout.
    fn take_in(&self, head: &str, there: &str, name: &str) -> Result<Option<Pushed>> {
        let _one = self.alone()?;
        let _ = self.wait_for_others();
        if self.head()?.as_deref() != Some(head) {
            return Err(Error::Moved(self.branch.clone()));
        }
        if let Some(why) = self.in_the_middle()? {
            return Ok(Some(Pushed::Waits(why.into())));
        }
        let mut c = self.git();
        let new = if run(c.args(["merge-base", "--is-ancestor", head, there]), b"")?.0 {
            there.to_string()
        } else {
            let mut c = self.git();
            c.args([
                "merge-tree",
                "--write-tree",
                "-z",
                "--name-only",
                "--no-messages",
                head,
                there,
            ]);
            let (ok, out, why) = run(&mut c, b"")?;
            let mut parts = out.split(|b| *b == 0).filter(|p| !p.is_empty()).map(text);
            let Some(tree) = parts.next() else {
                return Err(Error::Git(why));
            };
            if !ok {
                return Ok(Some(Pushed::Conflict(parts.collect())));
            }
            let named = self.whom()?.unwrap_or((OURS.into(), OURS.into()));
            let mut c = self.git();
            for (what, who) in [("AUTHOR", &named.0), ("COMMITTER", &named.1)] {
                let (name, email) = who.split_once(" <").unwrap_or_default();
                c.env(format!("GIT_{what}_NAME"), name)
                    .env(format!("GIT_{what}_EMAIL"), email.trim_end_matches('>'));
            }
            c.args([
                "commit-tree",
                &tree,
                "-p",
                head,
                "-p",
                there,
                "-m",
                &format!("Merge {name}"),
            ]);
            line(&mut c)?
        };
        let Some((files, index)) = self.between(Some(head), &new)? else {
            return Ok(Some(Pushed::Waits(
                "a link, another repository or a file whose name isn't UTF-8 changed there; run git pull".into(),
            )));
        };
        // The whole checkout can change, not only the source's folder.
        let all = self.whole();
        all.wait_for_others()?;
        // Git would change it on its way into the checkout, for example decrypt it.
        let paths = files.keys().map(|p| (p.clone(), false)).collect();
        if let Some(path) = all.kept_out(&paths)?.keys().next() {
            return Ok(Some(Pushed::Waits(format!(
                "{path} goes through a filter of Git; run git pull"
            ))));
        }
        let (left, cut_short) = all.cut_short()?;
        all.take_back(
            Some(head),
            cut_short.iter().filter(|(p, _)| !files.contains_key(*p)),
        )?;
        let mut known = BTreeMap::new();
        let mut objects = self.objects()?;
        for (path, (_, new)) in &files {
            let now = all.read_in(&mut objects, head, path)?;
            let mut any = vec![now, new.clone()];
            any.extend(cut_short.get(path).into_iter().flatten().cloned());
            known.insert(path.clone(), any);
            if let Some(why) = all.files.blocked(path)? {
                return Ok(Some(Pushed::Waits(why)));
            }
        }
        if let Some(path) = all.untouched(&mut objects, &mut known)?.first() {
            return Ok(Some(Pushed::Waits(format!(
                "{path} has an edit that isn't committed"
            ))));
        }
        all.note_doing(&[&left[..], &index].concat())?;
        let want = files.iter().map(|(p, (_, b))| (p.clone(), b.clone()));
        all.files.put(&want.collect(), &known)?;
        for (path, (runs, _)) in &files {
            if *runs {
                let at = all.files.at(path);
                let mut mode = fs::metadata(&at)?.permissions();
                mode.set_mode(mode.mode() | 0o111);
                fs::set_permissions(&at, mode)?;
            }
        }
        self.swap(&index, Some(head), new, None)?;
        all.note_doing(b"")?;
        Ok(None)
    }

    /// Edits that somebody saved in the moment in which the file was swapped. They went back, but may have been saved over since.
    pub fn kept(&self) -> Result<Vec<PathBuf>> {
        self.files.kept()
    }
}

/// The files of one commit.
pub struct FilesOf {
    objects: Objects,
    commit: String,
    under: String,
}
impl FilesOf {
    pub fn get(&mut self, path: &str) -> Result<Option<Vec<u8>>> {
        let path = format!("{}{path}", self.under);
        self.objects.file(&self.commit, &path)
    }
}
