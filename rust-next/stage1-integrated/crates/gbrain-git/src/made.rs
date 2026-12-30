//! A new repository with one commit, for files that come from somewhere else than Git. The commit can be made again until somebody uses it.

use crate::run::{git, line, output};
use crate::{Error, Result, Who, is_plain};
use std::fs;
use std::io::{BufWriter, ErrorKind, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Duration;

/// It has only this branch, and every file is in its first commit.
pub struct New {
    root: PathBuf,
    child: Child,
    to: BufWriter<ChildStdin>,
    alone: fs::File,
}

/// Held by this program and by the Git that it starts, which can outlive it. What another one left locked is free again, since nobody else uses this
/// repository before it's done.
pub(crate) fn alone(root: &Path) -> Result<fs::File> {
    let own = root.join(".git");
    let f = fs::File::create(own.join("gbrain-making"))?;
    f.lock()?;
    let mut left = vec![own.join("refs/heads")];
    left.push(own);
    for folder in left {
        for one in fs::read_dir(folder)? {
            let path = one?.path();
            if path.extension().is_some_and(|e| e == "lock") {
                fs::remove_file(path)?;
            }
        }
    }
    Ok(f)
}

/// For one that says nothing. It holds this as long as it runs.
pub(crate) fn held(c: &mut Command, alone: &fs::File) -> Result<()> {
    let out = c.stdout(alone.try_clone()?).output()?;
    if out.status.success() {
        return Ok(());
    }
    let why = String::from_utf8_lossy(&out.stderr);
    Err(Error::Git(why.trim().into()))
}

impl New {
    /// What was in this folder is gone.
    pub fn begin(root: &Path, branch: &str, who: &Who, why: &str, at: u64) -> Result<Self> {
        let mut left = 100;
        loop {
            match fs::remove_dir_all(root) {
                // If a program was killed here a moment ago, its Git still writes until it sees that.
                Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty && left > 0 => left -= 1,
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                _ => break,
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        fs::create_dir_all(root)?;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
        let init = ["init", "--quiet", "--template=", "--initial-branch", branch];
        output(git(root).args(init), b"")?;
        crate::run::check(root)?;
        // A file has the bytes that were given, whatever this machine does with other repositories.
        output(git(root).args(["config", "core.autocrlf", "false"]), b"")?;
        Self::one_commit(root, branch, who, why, at, alone(root)?)
    }
    /// Its one commit is made again, with the files it has, so that no other one ever had what goes out of it.
    pub fn again(root: &Path, branch: &str, who: &Who, why: &str, at: u64) -> Result<Self> {
        let alone = alone(root)?;
        let tree = line(git(root).args(["rev-parse", "--verify", "HEAD^{tree}"]))?;
        let mut new = Self::one_commit(root, branch, who, why, at, alone)?;
        writeln!(new.to, "M 040000 {tree} \"\"")?;
        Ok(new)
    }
    fn one_commit(
        root: &Path,
        branch: &str,
        who: &Who,
        why: &str,
        at: u64,
        alone: fs::File,
    ) -> Result<Self> {
        let mut child = git(root)
            .args(["fast-import", "--quiet", "--done", "--force"])
            .stdin(Stdio::piped())
            .stdout(alone.try_clone()?)
            .stderr(Stdio::piped())
            .spawn()?;
        let mut to = BufWriter::new(child.stdin.take().expect("piped"));
        write!(
            to,
            "commit refs/heads/{branch}\ncommitter {} <{}> {at} +0000\ndata {}\n{why}\n",
            who.name,
            who.email,
            why.len()
        )?;
        Ok(Self {
            root: root.into(),
            child,
            to,
            alone,
        })
    }
    /// It doesn't have to be there.
    pub fn take_out(&mut self, path: &str) -> Result<()> {
        if !is_plain(path) {
            return Err(Error::NotAFile(path.into()));
        }
        Ok(writeln!(self.to, "D \"{}\"", path.replace('"', "\\\""))?)
    }
    pub fn put(&mut self, path: &str, bytes: &[u8]) -> Result<()> {
        if !is_plain(path) {
            return Err(Error::NotAFile(path.into()));
        }
        let quoted = path.replace('"', "\\\"");
        write!(
            self.to,
            "M 100644 inline \"{quoted}\"\ndata {}\n",
            bytes.len()
        )?;
        self.to.write_all(bytes)?;
        Ok(self.to.write_all(b"\n")?)
    }
    /// The commit. Its files are in the folder too.
    pub fn end(self) -> Result<String> {
        let (root, alone) = self.commit()?;
        held(git(&root).args(["reset", "--quiet", "--hard"]), &alone)?;
        line(git(&root).args(["rev-parse", "--verify", "HEAD"]))
    }
    /// The commit, and the folder is left as it was. Another one has to follow.
    pub fn only_commit(self) -> Result<()> {
        self.commit().map(drop)
    }
    fn commit(self) -> Result<(PathBuf, fs::File)> {
        let Self {
            root,
            mut child,
            mut to,
            alone,
        } = self;
        // Without this line it makes no commit, so there is never one with half of the files.
        let sent = to.write_all(b"done\n").and_then(|()| to.flush());
        drop(to);
        let mut why = String::new();
        let mut errors = child.stderr.take().expect("piped");
        errors.read_to_string(&mut why)?;
        if !child.wait()?.success() {
            return Err(Error::Git(why.trim().into()));
        }
        sent?;
        Ok((root, alone))
    }
}
