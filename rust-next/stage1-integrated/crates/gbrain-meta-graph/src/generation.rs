#![forbid(unsafe_code)]

use crate::meta::{
    create_unique_tmp_0600_nofollow, ensure_dir_for_open, open_regular_optional_file,
    open_regular_required_file, open_regular_rw_nofollow, path_exists_no_symlink,
    read_regular_optional_file, sync_dir_path, write_atomic_file,
};
use gbrain_wal::fs::sync_file_strict;
use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;

#[derive(Clone, Copy)]
pub(crate) struct Family {
    manifest: &'static str,
    fixed: &'static [&'static str],
    versioned: &'static [&'static str],
    separator: &'static str,
}

pub(crate) const META: Family = Family {
    manifest: "meta.files",
    fixed: &["meta_gen.json"],
    versioned: &[
        "meta_fixed.bin",
        "slug_pool.bin",
        "bodies.bin",
        "slug_hash.bin",
        "meta_dicts.json",
        "slug_deltas.bin",
        "chunks_auth.json",
        "meta_acl_policies.json",
    ],
    separator: ".gen",
};
pub(crate) const INDEX: Family = Family {
    manifest: "roaring.files",
    fixed: &["roaring_gen.json", "roaring_versions.json"],
    versioned: &[
        "roaring_idx.bin",
        "page_chunks.bin",
        "page_tags_auth.json",
        "roaring_deltas.bin",
    ],
    separator: "_g",
};
pub(crate) const GRAPH: Family = Family {
    manifest: "csr.files",
    fixed: &["csr_links.json", "csr_gen.json"],
    versioned: &[
        "csr_meta.bin",
        "csr_fwd_off.bin",
        "csr_fwd_edges.bin",
        "csr_rev_off.bin",
        "csr_rev_edges.bin",
        "csr_deltas.bin",
    ],
    separator: "_g",
};
pub(crate) const ACL: Family = Family {
    manifest: "acl.files",
    fixed: &["acl_state.bin"],
    versioned: &[],
    separator: "",
};
pub(crate) const FACTS: Family = Family {
    manifest: "facts.files",
    fixed: &["facts_store.json"],
    versioned: &[],
    separator: "",
};

#[derive(Serialize, Deserialize)]
struct Staged {
    tmp: String,
    append_at: Option<u64>,
}

#[derive(Default, Serialize, Deserialize)]
struct Inventory {
    lengths: BTreeMap<String, u64>,
    staged: BTreeMap<String, Staged>,
}

pub(crate) struct Generation<'a> {
    root: &'a Path,
    family: Family,
    inventory: Inventory,
    _lock: File,
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn temporary_target(name: &str) -> Option<&str> {
    let (target, suffix) = name.rsplit_once(".tmp.")?;
    let (pid, nonce) = suffix.split_once('.')?;
    (pid.parse::<u32>()
        .is_ok_and(|id| id > 0 && id.to_string() == pid)
        && nonce.len() == 16
        && nonce
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    .then_some(target)
}

impl Family {
    fn owns(self, name: &str) -> bool {
        if self.fixed.contains(&name) || self.versioned.contains(&name) {
            return true;
        }
        if self.versioned.is_empty() {
            return false;
        }
        let Some((stem, ext)) = name.rsplit_once('.') else {
            return false;
        };
        let Some((base, n)) = stem.rsplit_once(self.separator) else {
            return false;
        };
        n.parse::<u64>().is_ok_and(|id| id.to_string() == n)
            && self.versioned.contains(&format!("{base}.{ext}").as_str())
    }

    fn pending(self) -> String {
        format!("{}.pending", self.manifest)
    }

    pub(crate) fn open(self, root: &Path) -> io::Result<Generation<'_>> {
        ensure_dir_for_open(root)?;
        let lock = open(
            root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        flock(&lock, FlockOperation::LockExclusive)?;
        let pending = read_regular_optional_file(&root.join(self.pending()))?;
        let recovering = pending.is_some();
        let raw = if recovering {
            pending
        } else {
            read_regular_optional_file(&root.join(self.manifest))?
        };
        let mut generation = Generation {
            root,
            family: self,
            _lock: lock.into(),
            inventory: raw
                .as_deref()
                .map(serde_json::from_slice)
                .transpose()
                .map_err(|e| invalid(e.to_string()))?
                .unwrap_or_default(),
        };
        if recovering {
            generation.install()?;
        } else {
            generation.validate()?;
        }
        generation.inventory.staged.clear();
        generation.sweep(raw.is_some())?;
        Ok(generation)
    }
}

impl Generation<'_> {
    fn validate(&self) -> io::Result<()> {
        for (name, &len) in &self.inventory.lengths {
            if !self.family.owns(name) {
                return Err(invalid("unexpected inventory entry"));
            }
            let Some(file) = open_regular_optional_file(&self.root.join(name))? else {
                let kind = if self.family.manifest == INDEX.manifest {
                    io::ErrorKind::NotFound
                } else {
                    io::ErrorKind::InvalidData
                };
                return Err(io::Error::new(
                    kind,
                    format!("missing checkpoint file {name}"),
                ));
            };
            let actual = file.metadata()?.len();
            if actual != len {
                let kind = if actual < len {
                    io::ErrorKind::UnexpectedEof
                } else {
                    io::ErrorKind::InvalidData
                };
                return Err(io::Error::new(
                    kind,
                    format!("{name}: expected {len} bytes, found {actual}"),
                ));
            }
        }
        Ok(())
    }

    fn sweep(&self, committed: bool) -> io::Result<()> {
        let mut removed = false;
        for entry in fs::read_dir(self.root)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if self.inventory.lengths.contains_key(&name) {
                continue;
            }
            if self.family.owns(&name) {
                path_exists_no_symlink(&entry.path())?;
                if !committed {
                    return Err(invalid(format!(
                        "missing {} for {name}",
                        self.family.manifest
                    )));
                }
            } else if !temporary_target(&name)
                .is_some_and(|n| self.family.owns(n) || n == self.family.pending())
            {
                continue;
            }
            if !entry.file_type()?.is_file() {
                return Err(invalid("non-regular checkpoint file"));
            }
            fs::remove_file(entry.path())?;
            removed = true;
        }
        if removed {
            sync_dir_path(self.root)?;
        }
        Ok(())
    }

    pub(crate) fn clear(&mut self) {
        self.inventory.lengths.clear();
    }

    pub(crate) fn retire(&mut self, name: &str) {
        self.inventory.lengths.remove(name);
    }

    pub(crate) fn stage(&mut self, name: &str, append: bool) -> io::Result<File> {
        if !self.family.owns(name) {
            return Err(invalid("unexpected checkpoint filename"));
        }
        let (path, file) = create_unique_tmp_0600_nofollow(self.root, name)?;
        let append_at = if append {
            self.inventory.lengths.get(name).copied()
        } else {
            None
        };
        self.inventory.staged.insert(
            name.to_string(),
            Staged {
                tmp: path.file_name().unwrap().to_string_lossy().into_owned(),
                append_at,
            },
        );
        Ok(file)
    }

    pub(crate) fn put(&mut self, name: &str, bytes: &[u8]) -> io::Result<File> {
        let mut file = self.stage(name, false)?;
        file.write_all(bytes)?;
        Ok(file)
    }

    pub(crate) fn commit(self) -> io::Result<()> {
        self.commit_with(|| {})
    }

    pub(crate) fn commit_with(mut self, published: impl FnOnce()) -> io::Result<()> {
        for (name, stage) in &self.inventory.staged {
            let file = open_regular_required_file(&self.root.join(&stage.tmp))?;
            sync_file_strict(&file)?;
            let len = stage
                .append_at
                .unwrap_or(0)
                .checked_add(file.metadata()?.len())
                .ok_or_else(|| invalid("file too large"))?;
            self.inventory.lengths.insert(name.clone(), len);
        }
        sync_dir_path(self.root)?;
        write_atomic_file(
            self.root,
            &self.family.pending(),
            &serde_json::to_vec(&self.inventory)?,
        )?;
        published();
        self.install()?;
        self.sweep(true)
    }

    fn install(&self) -> io::Result<()> {
        sync_dir_path(self.root)?;
        for (name, stage) in &self.inventory.staged {
            if !self.family.owns(name)
                || temporary_target(&stage.tmp) != Some(name)
                || !self.inventory.lengths.contains_key(name)
            {
                return Err(invalid("invalid staged checkpoint path"));
            }
            let tmp = self.root.join(&stage.tmp);
            let dst = self.root.join(name);
            if let Some(offset) = stage.append_at {
                let mut src = open_regular_required_file(&tmp)?;
                let mut file = open_regular_rw_nofollow(&dst)?;
                if file.metadata()?.len() < offset {
                    return Err(invalid("short checkpoint prefix"));
                }
                file.seek(SeekFrom::Start(offset))?;
                io::copy(&mut src, &mut file)?;
                sync_file_strict(&file)?;
            } else if path_exists_no_symlink(&tmp)? {
                fs::rename(tmp, dst)?;
            }
        }
        self.validate()?;
        sync_dir_path(self.root)?;
        fs::rename(
            self.root.join(self.family.pending()),
            self.root.join(self.family.manifest),
        )?;
        sync_dir_path(self.root)
    }
}
