//! Running Git.

use crate::{Error, Result};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::Duration;

/// Git as this crate needs it: everything it writes is on disk when it's done, no hooks, no questions, and nothing from the surroundings that
/// would point it to another repository.
pub fn git(dir: &Path) -> Command {
    let mut c = with_hooks(dir);
    c.env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .args(["-c", "core.hooksPath=/dev/null"]);
    c
}
/// The same with the repository's hooks.
pub fn with_hooks(dir: &Path) -> Command {
    let mut c = Command::new("git");
    for (k, _) in std::env::vars_os() {
        let name = k.to_string_lossy();
        // How to reach a remote is the owner's business.
        if name.starts_with("GIT_") && !name.starts_with("GIT_SSH") && name != "GIT_ASKPASS" {
            c.env_remove(&k);
        }
    }
    c.current_dir(dir)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // For the repositories that this crate makes itself, whatever the owner chose for his own.
        .env("GIT_DEFAULT_REF_FORMAT", "files")
        .args(["-c", "core.fsync=all", "-c", "core.fsyncMethod=fsync"])
        .args(["-c", "gc.auto=0"])
        .args([
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=60",
        ]);
    c
}

/// Whether this Git can do what this crate needs, writing to disk before it answers included. An older one leaves out what it doesn't know and says
/// nothing.
pub fn check(dir: &Path) -> Result<()> {
    let version = line(git(dir).arg("version"))?;
    let mut parts = version.trim_start_matches("git version ").split('.');
    let mut part = || {
        parts
            .next()
            .and_then(|p| p.parse::<u32>().ok())
            .unwrap_or(0)
    };
    if (part(), part()) < (2, 40) {
        return Err(Error::Git(format!(
            "{version} is too old, install 2.40 or newer"
        )));
    }
    let fsync = line(git(dir).args(["config", "--get", "core.fsync"]))?;
    if fsync != "all" {
        return Err(Error::Git(format!(
            "it says core.fsync is {fsync:?}, so a commit could be lost in a power cut"
        )));
    }
    Ok(())
}

/// Whether somebody else has a lock that it needed. A reftable has one for all branches, and Git doesn't name that file.
pub(crate) fn is_locked(why: &str) -> bool {
    why.contains(".lock") || why.contains("cannot lock references")
}
/// Its output and whether it went well. A lock that somebody else holds for a moment is waited for.
pub fn run(c: &mut Command, input: &[u8]) -> Result<(bool, Vec<u8>, String)> {
    let mut wait = Duration::from_millis(2);
    loop {
        let mut child = c
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut to = child.stdin.take().expect("piped");
        let out = std::thread::scope(|s| {
            s.spawn(move || {
                // It may stop reading early. What it says then is in its answer.
                let _ = to.write_all(input);
            });
            child.wait_with_output()
        })?;
        let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !out.status.success() && is_locked(&why) && wait < Duration::from_secs(1) {
            std::thread::sleep(wait);
            wait *= 2;
            continue;
        }
        return Ok((out.status.success(), out.stdout, why));
    }
}
pub fn output(c: &mut Command, input: &[u8]) -> Result<Vec<u8>> {
    let (ok, out, why) = run(c, input)?;
    if ok { Ok(out) } else { Err(Error::Git(why)) }
}
pub fn line(c: &mut Command) -> Result<String> {
    let out = output(c, b"")?;
    Ok(String::from_utf8_lossy(&out).trim_end_matches('\n').into())
}

/// What it says, one piece up to a NUL at a time. All of it doesn't have to fit into memory.
pub fn parts(c: &mut Command, mut each: impl FnMut(&[u8])) -> Result<()> {
    let mut child = c
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut from = BufReader::with_capacity(1 << 16, child.stdout.take().expect("piped"));
    let mut errors = child.stderr.take().expect("piped");
    let mut part = Vec::new();
    // Read beside the rest: a Git with much to complain about would wait for somebody to hear it.
    let (read, why) = std::thread::scope(|s| {
        let why = s.spawn(move || {
            let mut why = Vec::new();
            let _ = errors.read_to_end(&mut why);
            why
        });
        let read = loop {
            part.clear();
            match from.read_until(0, &mut part) {
                Ok(0) => break Ok(()),
                Ok(_) => each(part.strip_suffix(&[0]).unwrap_or(&part)),
                Err(e) => break Err(e),
            }
        };
        drop(from);
        (read, why.join().unwrap_or_default())
    });
    let status = child.wait()?;
    read?;
    if status.success() {
        Ok(())
    } else {
        Err(Error::Git(String::from_utf8_lossy(&why).trim().to_string()))
    }
}
#[cfg(test)]
#[test]
fn a_git_that_complains_much_is_heard_to_its_end() {
    let mut c = Command::new("sh");
    c.args(["-c", "head -c 300000 /dev/zero | tr '\\0' e >&2; printf 'a\\0b\\0'"]);
    let mut all = Vec::new();
    parts(&mut c, |p| all.push(p.to_vec())).unwrap();
    assert_eq!(all, [b"a", b"b"]);
}

/// A Git that has locked a branch and waits for the word to move it. If this ends without it, the branch stays.
pub struct Going {
    child: Child,
    to: Option<ChildStdin>,
    from: BufReader<ChildStdout>,
}
impl Going {
    pub fn start(c: &mut Command) -> Result<Self> {
        let mut child = c
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let to = child.stdin.take();
        let from = BufReader::new(child.stdout.take().expect("piped"));
        Ok(Self { child, to, from })
    }
    /// Says it, and waits for as many answers. Otherwise what Git has against it.
    pub fn ask(&mut self, what: &str, answers: usize) -> std::result::Result<(), String> {
        // If Git stops reading early, its answer says why.
        let _ = self.to.as_mut().map(|to| to.write_all(what.as_bytes()));
        for _ in 0..answers {
            let mut said = String::new();
            let _ = self.from.read_line(&mut said);
            if !said.ends_with(": ok\n") {
                self.to = None;
                let mut why = String::new();
                let from = self.child.stderr.as_mut().expect("piped");
                let _ = from.read_to_string(&mut why);
                return Err(format!("{said}{}", why.trim()));
            }
        }
        Ok(())
    }
    pub fn go(mut self) -> Result<()> {
        self.ask("commit\n", 1).map_err(Error::Git)
    }
}
impl Drop for Going {
    fn drop(&mut self) {
        // It takes its locks away when nothing more can come.
        self.to = None;
        let _ = self.child.wait();
    }
}

/// One Git that hands out objects as long as it lives.
pub struct Objects {
    child: Child,
    to: ChildStdin,
    from: BufReader<ChildStdout>,
    /// Folders by commit and path. Git would read a big one again for each file in it.
    folders: HashMap<String, Folder>,
}
impl Objects {
    pub fn open(dir: &Path) -> Result<Self> {
        let mut child = git(dir)
            .args(["cat-file", "--batch", "-z"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let to = child.stdin.take().expect("piped");
        let from = BufReader::new(child.stdout.take().expect("piped"));
        Ok(Self {
            child,
            to,
            from,
            folders: HashMap::new(),
        })
    }
    /// A file as it is in this commit. A folder, a link or another repository of that name is an error.
    pub fn file(&mut self, commit: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        let id = match self.folder(commit, folder)?.get(name) {
            None => return Ok(None),
            Some((mode, id)) if mode.starts_with(b"100") => id,
            Some(_) => return Err(Error::NotAFile(path.into())),
        };
        self.blob(&id).map(Some)
    }
    /// Empty if there is none. That one can't be read is an error, or a file would look as if it were gone.
    fn folder(&mut self, commit: &str, folder: &str) -> Result<&Folder> {
        let at = format!("{commit}:{folder}");
        if !self.folders.contains_key(&at) {
            let entries = match self.ask(&at)? {
                Some((id, kind, bytes)) if kind == "tree" => Folder::new(bytes, id.len() / 2),
                Some(_) => Folder::default(),
                None => {
                    let (above, name) = folder.rsplit_once('/').unwrap_or(("", folder));
                    let is_there = folder.is_empty() || {
                        let above = self.folder(commit, above)?.get(name);
                        above.is_some_and(|(mode, _)| mode.starts_with(b"4"))
                    };
                    if is_there {
                        return Err(Error::Git(format!("{at} can't be read")));
                    }
                    Folder::default()
                }
            };
            self.folders.insert(at.clone(), entries);
        }
        Ok(&self.folders[&at])
    }
    pub fn blob(&mut self, id: &str) -> Result<Vec<u8>> {
        let it = self.get(id)?;
        it.map(|o| o.1)
            .ok_or_else(|| Error::Git(format!("object {id} is missing")))
    }
    /// A file's id and bytes, by its id. `None` if there is none.
    pub fn get(&mut self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        match self.ask(id)? {
            None => Ok(None),
            Some((id, kind, bytes)) if kind == "blob" => Ok(Some((id, bytes))),
            Some(_) => Err(Error::NotAFile(id.into())),
        }
    }
    /// Id, kind and bytes.
    fn ask(&mut self, name: &str) -> Result<Option<(String, String, Vec<u8>)>> {
        self.to.write_all(name.as_bytes())?;
        self.to.write_all(&[0])?;
        self.to.flush()?;
        let mut head = String::new();
        self.from.read_line(&mut head)?;
        let head = head.trim_end_matches('\n');
        if head.ends_with(" missing") {
            return Ok(None);
        }
        let mut parts = head.rsplitn(3, ' ');
        let (Some(size), Some(kind), Some(id)) = (parts.next(), parts.next(), parts.next()) else {
            return Err(Error::Git(format!("cat-file answered {head:?} for {name}")));
        };
        let size: usize = size
            .parse()
            .map_err(|_| Error::Git(format!("cat-file answered {head:?} for {name}")))?;
        let mut bytes = vec![0; size + 1];
        self.from.read_exact(&mut bytes)?;
        bytes.pop();
        Ok(Some((id.into(), kind.into(), bytes)))
    }
}
/// As Git keeps it: `mode name`, a zero and the bytes of the id, for each thing in it. One with a hundred thousand files is read for one of them, so
/// nothing is taken apart that nobody asks for.
#[derive(Default)]
struct Folder {
    all: Vec<u8>,
    /// Where each one begins.
    starts: Vec<usize>,
    /// How long an id is.
    id: usize,
}
impl Folder {
    fn new(all: Vec<u8>, id: usize) -> Self {
        let (mut starts, mut at) = (Vec::new(), 0);
        while let Some(end) = all[at..].iter().position(|b| *b == 0) {
            let next = at + end + 1 + id;
            if next > all.len() {
                break;
            }
            starts.push(at);
            at = next;
        }
        Self { all, starts, id }
    }
    /// Mode, name and id.
    fn one(&self, start: usize) -> (&[u8], &[u8], &[u8]) {
        let one = &self.all[start..];
        let space = one.iter().position(|b| *b == b' ').unwrap_or(0);
        let end = one.iter().position(|b| *b == 0).unwrap_or(space + 1);
        (
            &one[..space],
            &one[space + 1..end],
            &one[end + 1..][..self.id],
        )
    }
    /// The mode and id of what has this name.
    fn get(&self, name: &str) -> Option<(&[u8], String)> {
        // A folder's name is sorted as if it ended with a slash.
        let sorted = |start: &usize, as_folder: bool| {
            let (mode, there, _) = self.one(*start);
            let end = |is: bool| is.then_some(&b'/');
            let there = there.iter().chain(end(mode.starts_with(b"4")));
            there.cmp(name.as_bytes().iter().chain(end(as_folder)))
        };
        let find = |as_folder| {
            let at = self.starts.binary_search_by(|s| sorted(s, as_folder));
            at.ok().map(|n| self.starts[n])
        };
        // In case somebody's tool hasn't sorted them.
        let by_hand = || {
            let mut all = self.starts.iter().copied();
            all.find(|s| self.one(*s).1 == name.as_bytes())
        };
        let start = find(false).or_else(|| find(true)).or_else(by_hand)?;
        let (mode, _, id) = self.one(start);
        let id = id.iter().fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        });
        Some((mode, id))
    }
}
impl Drop for Objects {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_in_a_folder_is_found_whatever_its_order() {
        let sorted = ["a-b", "a.md", "a", "a0", "ab", "b", "\u{e9}.md"];
        let mut other = sorted;
        other.reverse();
        for names in [sorted, other] {
            let mut all = Vec::new();
            for (n, name) in names.iter().enumerate() {
                let mode = if ["a", "b"].contains(name) {
                    "40000"
                } else {
                    "100644"
                };
                all.extend(format!("{mode} {name}\0").bytes());
                all.extend([n as u8; 20]);
            }
            let folder = Folder::new(all, 20);
            for (n, name) in names.iter().enumerate() {
                assert_eq!(folder.get(name).unwrap().1, format!("{n:02x}").repeat(20));
            }
            for name in ["", "a-", "a.", "c"] {
                assert!(folder.get(name).is_none(), "{name}");
            }
        }
        assert!(Folder::new(Vec::new(), 20).get("a").is_none());
    }
}
