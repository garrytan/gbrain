//! A new repository with one commit, for files that come from somewhere else than Git.

use crate::run::{git, line, output};
use crate::{Error, Result, Who, is_plain};
use std::fs;
use std::io::{BufWriter, ErrorKind, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::time::Duration;

/// It has only this branch, and every file is in its first commit.
pub struct New {
    root: PathBuf,
    child: Child,
    to: BufWriter<ChildStdin>,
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
        let mut child = git(root)
            .args(["fast-import", "--quiet", "--done"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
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
        })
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
        let Self {
            root,
            mut child,
            mut to,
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
        output(git(&root).args(["reset", "--quiet", "--hard"]), b"")?;
        line(git(&root).args(["rev-parse", "--verify", "HEAD"]))
    }
}
