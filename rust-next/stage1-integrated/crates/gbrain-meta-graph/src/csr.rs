#![forbid(unsafe_code)]

use crate::meta::{
    path_exists_no_symlink, read_regular_optional_file, remove_file_if_exists, sync_dir_path,
    write_atomic_file_synced,
};
use gbrain_contract::{
    ConsistentSnapshot, ContractError, EdgeDeltaOp, LinkDeleteSelector, LinkIdentity, LinkKind,
    PackedEdgeDelta, link_kind_for_type,
};
use gbrain_wal::codec::decode_link_kind;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

const CSR_MAGIC: &[u8; 8] = b"GBCSR001";
const CSR_DELTAS_V2_MAGIC: &[u8; 8] = b"GBCSRD02";
const CSR_GEN_FILE: &str = "csr_gen.json";
const CSR_LINKS_FILE: &str = "csr_links.json";
pub const MAX_SUPERSESSION_HOPS: usize = 8;
pub const MAX_VISITED_NODES: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CsrGenPointer {
    generation: u64,
    csr_meta: String,
    fwd_off: String,
    fwd_edges: String,
    rev_off: String,
    rev_edges: String,
}

fn validate_csr_filename(name: &str) -> io::Result<()> {
    let mut comps = Path::new(name).components();
    let single_normal = matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    );
    if !single_normal
        || name.is_empty()
        || name.contains('\0')
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid filename in {CSR_GEN_FILE}: {name:?}"),
        ));
    }
    Ok(())
}

fn load_csr_gen_pointer(root: &Path) -> io::Result<Option<CsrGenPointer>> {
    let p = root.join(CSR_GEN_FILE);
    let Some(raw) = read_regular_optional_file(&p)? else {
        return Ok(None);
    };
    let ptr: CsrGenPointer = serde_json::from_slice(&raw).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt {CSR_GEN_FILE}: {e}"),
        )
    })?;
    for name in [
        &ptr.csr_meta,
        &ptr.fwd_off,
        &ptr.fwd_edges,
        &ptr.rev_off,
        &ptr.rev_edges,
    ] {
        validate_csr_filename(name)?;
    }
    Ok(Some(ptr))
}

fn active_deltas_filename(generation: u64) -> String {
    if generation == 0 {
        "csr_deltas.bin".to_string()
    } else {
        format!("csr_deltas_g{generation}.bin")
    }
}

fn active_csr_paths(root: &Path) -> io::Result<(Option<CsrGenPointer>, PathBuf, PathBuf, PathBuf, PathBuf, PathBuf)> {
    if let Some(ptr) = load_csr_gen_pointer(root)? {
        Ok((
            Some(ptr.clone()),
            root.join(&ptr.csr_meta),
            root.join(&ptr.fwd_off),
            root.join(&ptr.fwd_edges),
            root.join(&ptr.rev_off),
            root.join(&ptr.rev_edges),
        ))
    } else {
        Ok((
            None,
            root.join("csr_meta.bin"),
            root.join("csr_fwd_off.bin"),
            root.join("csr_fwd_edges.bin"),
            root.join("csr_rev_off.bin"),
            root.join("csr_rev_edges.bin"),
        ))
    }
}

/// 5-byte packed CSR edge (`neighbor: u32` LE + `kind: u8` where `LinkKind::Supersedes = 4`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CsrEdge {
    pub neighbor: u32,
    pub kind: LinkKind,
}

impl CsrEdge {
    pub const ENCODED_BYTES: usize = 5;

    #[inline]
    pub fn encode(self) -> [u8; 5] {
        let n = self.neighbor.to_le_bytes();
        [n[0], n[1], n[2], n[3], self.kind as u8]
    }

    #[inline]
    pub fn decode(b: &[u8; 5]) -> Self {
        let neighbor = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        let kind = decode_link_kind(b[4]).unwrap_or(LinkKind::Other);
        Self { neighbor, kind }
    }
}

struct CsrDisk {
    num_nodes: u32,
    num_fwd_edges: u64,
    _num_rev_edges: u64,
    fwd_off: Arc<File>,
    fwd_edges: Arc<File>,
    rev_off: Arc<File>,
    rev_edges: Arc<File>,
}

#[derive(Clone, Copy)]
enum CsrCompactionOp {
    Delta(PackedEdgeDelta),
    Purge(u32),
}

#[derive(Default)]
struct CsrDeltaState {
    added_fwd: HashMap<u32, Vec<CsrEdge>>,
    added_rev: HashMap<u32, Vec<CsrEdge>>,
    removed: HashSet<(u32, u32, u8)>,
    purged_slots: HashSet<u32>,
    /// Records concurrent mutations while `compact_contraction` is rebuilding disk files
    /// so they are replayed onto the post-compaction overlay instead of being discarded.
    compaction_journal: Option<Vec<CsrCompactionOp>>,
}

impl CsrDeltaState {
    fn apply_purge_locked(&mut self, slot: u32) {
        self.purged_slots.insert(slot);
        self.added_fwd.remove(&slot);
        self.added_rev.remove(&slot);
        for v in self.added_fwd.values_mut() {
            v.retain(|e| e.neighbor != slot);
        }
        for v in self.added_rev.values_mut() {
            v.retain(|e| e.neighbor != slot);
        }
        self.added_fwd.retain(|_, v| !v.is_empty());
        self.added_rev.retain(|_, v| !v.is_empty());
        self.removed.retain(|&(s, d, _)| s != slot && d != slot);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedLinkRow {
    src_slot: u32,
    dst_slot: u32,
    link_type: String,
    provenance: String,
}

#[derive(Default)]
struct LinkProvenanceState {
    entries: BTreeSet<LinkIdentity>,
    csr_refcounts: HashMap<(u32, u32, u8), usize>,
}

impl LinkProvenanceState {
    fn from_entries(entries: BTreeSet<LinkIdentity>) -> Self {
        let mut csr_refcounts = HashMap::new();
        for link in &entries {
            let kind = link_kind_for_type(&link.link_type);
            *csr_refcounts
                .entry((link.src_slot, link.dst_slot, kind as u8))
                .or_insert(0) += 1;
        }
        Self {
            entries,
            csr_refcounts,
        }
    }

    fn apply_edge_delta_locked(st: &mut CsrDeltaState, d: &PackedEdgeDelta) {
        if let Some(journal) = st.compaction_journal.as_mut() {
            journal.push(CsrCompactionOp::Delta(*d));
        }
        match d.op {
            EdgeDeltaOp::Add => {
                st.removed.remove(&(d.src_slot, d.dst_slot, d.kind as u8));
                let fwd_e = CsrEdge {
                    neighbor: d.dst_slot,
                    kind: d.kind,
                };
                let fwd_list = st.added_fwd.entry(d.src_slot).or_default();
                if !fwd_list.contains(&fwd_e) {
                    fwd_list.push(fwd_e);
                }
                let rev_e = CsrEdge {
                    neighbor: d.src_slot,
                    kind: d.kind,
                };
                let rev_list = st.added_rev.entry(d.dst_slot).or_default();
                if !rev_list.contains(&rev_e) {
                    rev_list.push(rev_e);
                }
            }
            EdgeDeltaOp::Remove => {
                st.removed.insert((d.src_slot, d.dst_slot, d.kind as u8));
                if let Some(v) = st.added_fwd.get_mut(&d.src_slot) {
                    v.retain(|e| !(e.neighbor == d.dst_slot && e.kind == d.kind));
                }
                if let Some(v) = st.added_rev.get_mut(&d.dst_slot) {
                    v.retain(|e| !(e.neighbor == d.src_slot && e.kind == d.kind));
                }
            }
        }
    }
}

/// Pure-safe `FileExt::read_at` Packed Binary CSR Graph (`5 B/edge`, fwd+rev)
/// supporting `LinkKind::Supersedes = 4`, orthogonal 2D link provenance ref-counting
/// (`(from_slot, to_slot, link_type, source)`), live `wal_tail` fusion, deletion set,
/// write-time `supersedes` DAG acyclicity, and O(N) contraction compaction.
pub struct PackedCsrGraph {
    root: PathBuf,
    disk_gen: AtomicU64,
    disk: RwLock<Option<CsrDisk>>,
    link_store: RwLock<LinkProvenanceState>,
    deltas: RwLock<CsrDeltaState>,
    deltas_dirty: AtomicBool,
    dirty_gen: AtomicU64,
    persisted_gen: AtomicU64,
    persist_lock: Mutex<()>,
    compact_lock: Mutex<()>,
}

impl PackedCsrGraph {
    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let (ptr_opt, meta_path, fwd_off_p, fwd_edges_p, rev_off_p, rev_edges_p) =
            active_csr_paths(&root)?;
        let disk = if ptr_opt.is_some() || path_exists_no_symlink(&meta_path)? {
            let open_reg = |p: &Path| -> io::Result<File> {
                let sym = std::fs::symlink_metadata(p)?;
                if sym.file_type().is_symlink() || !sym.file_type().is_file() {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!("refusing symlink or non-regular CSR file: {}", p.display()),
                    ));
                }
                File::open(p)
            };
            let mut mf = open_reg(&meta_path)?;
            let mut hdr = Vec::new();
            io::Read::read_to_end(&mut mf, &mut hdr)?;
            if hdr.len() < 28 || &hdr[0..8] != CSR_MAGIC {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt csr_meta.bin header/magic",
                ));
            }
            let num_nodes = u32::from_le_bytes(hdr[8..12].try_into().unwrap());
            let num_fwd_edges = u64::from_le_bytes(hdr[12..20].try_into().unwrap());
            let num_rev_edges = u64::from_le_bytes(hdr[20..28].try_into().unwrap());
            let fwd_off = open_reg(&fwd_off_p)?;
            let fwd_edges = open_reg(&fwd_edges_p)?;
            let rev_off = open_reg(&rev_off_p)?;
            let rev_edges = open_reg(&rev_edges_p)?;
            let expected_off_len = u64::from(num_nodes)
                .checked_add(1)
                .and_then(|v| v.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr_off size overflow"))?;
            let expected_fwd_len = num_fwd_edges
                .checked_mul(CsrEdge::ENCODED_BYTES as u64)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr_fwd_edges size overflow"))?;
            let expected_rev_len = num_rev_edges
                .checked_mul(CsrEdge::ENCODED_BYTES as u64)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr_rev_edges size overflow"))?;
            if fwd_off.metadata()?.len() < expected_off_len
                || rev_off.metadata()?.len() < expected_off_len
                || fwd_edges.metadata()?.len() < expected_fwd_len
                || rev_edges.metadata()?.len() < expected_rev_len
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt CSR file lengths smaller than csr_meta header",
                ));
            }
            Some(CsrDisk {
                num_nodes,
                num_fwd_edges,
                _num_rev_edges: num_rev_edges,
                fwd_off: Arc::new(fwd_off),
                fwd_edges: Arc::new(fwd_edges),
                rev_off: Arc::new(rev_off),
                rev_edges: Arc::new(rev_edges),
            })
        } else {
            None
        };

        let cur_gen = ptr_opt.as_ref().map(|p| p.generation).unwrap_or(0);
        let deltas_path = root.join(active_deltas_filename(cur_gen));
        let (deltas, link_store) =
            Self::load_deltas_and_links_file(&deltas_path, &root.join(CSR_LINKS_FILE))?;
        Ok(Self {
            root,
            disk_gen: AtomicU64::new(cur_gen),
            disk: RwLock::new(disk),
            link_store: RwLock::new(link_store),
            deltas: RwLock::new(deltas),
            deltas_dirty: AtomicBool::new(false),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
            persist_lock: Mutex::new(()),
            compact_lock: Mutex::new(()),
        })
    }

    fn write_generation_data_files(
        root: &Path,
        num_nodes: u32,
        edges: &[(u32, u32, LinkKind)],
    ) -> io::Result<(Option<CsrGenPointer>, CsrGenPointer, CsrDisk)> {
        std::fs::create_dir_all(root)?;
        let n = num_nodes as usize;

        let mut fwd_deg = vec![0_u32; n];
        let mut rev_deg = vec![0_u32; n];
        for &(s, d, _) in edges {
            if (s as usize) < n && (d as usize) < n {
                fwd_deg[s as usize] += 1;
                rev_deg[d as usize] += 1;
            }
        }

        let mut fwd_off = vec![0_u32; n + 1];
        let mut rev_off = vec![0_u32; n + 1];
        for i in 0..n {
            fwd_off[i + 1] = fwd_off[i] + fwd_deg[i];
            rev_off[i + 1] = rev_off[i] + rev_deg[i];
        }

        let total_fwd = fwd_off[n] as usize;
        let total_rev = rev_off[n] as usize;
        let mut fwd_edges = vec![0_u8; total_fwd * CsrEdge::ENCODED_BYTES];
        let mut rev_edges = vec![0_u8; total_rev * CsrEdge::ENCODED_BYTES];
        let mut fwd_cur = fwd_off[..n].to_vec();
        let mut rev_cur = rev_off[..n].to_vec();

        for &(s, d, kind) in edges {
            if (s as usize) < n && (d as usize) < n {
                let fp = (fwd_cur[s as usize] as usize) * CsrEdge::ENCODED_BYTES;
                fwd_edges[fp..fp + 5].copy_from_slice(&CsrEdge { neighbor: d, kind }.encode());
                fwd_cur[s as usize] += 1;

                let rp = (rev_cur[d as usize] as usize) * CsrEdge::ENCODED_BYTES;
                rev_edges[rp..rp + 5].copy_from_slice(&CsrEdge { neighbor: s, kind }.encode());
                rev_cur[d as usize] += 1;
            }
        }

        let mut fwd_off_bytes = Vec::with_capacity((n + 1) * 4);
        for &o in &fwd_off {
            fwd_off_bytes.extend_from_slice(&o.to_le_bytes());
        }
        let mut rev_off_bytes = Vec::with_capacity((n + 1) * 4);
        for &o in &rev_off {
            rev_off_bytes.extend_from_slice(&o.to_le_bytes());
        }

        let mut meta = Vec::with_capacity(28);
        meta.extend_from_slice(CSR_MAGIC);
        meta.extend_from_slice(&num_nodes.to_le_bytes());
        meta.extend_from_slice(&(total_fwd as u64).to_le_bytes());
        meta.extend_from_slice(&(total_rev as u64).to_le_bytes());

        let prev_ptr = load_csr_gen_pointer(root)?;
        let next_gen = prev_ptr.as_ref().map(|p| p.generation + 1).unwrap_or(1);
        let new_ptr = CsrGenPointer {
            generation: next_gen,
            csr_meta: format!("csr_meta_g{next_gen}.bin"),
            fwd_off: format!("csr_fwd_off_g{next_gen}.bin"),
            fwd_edges: format!("csr_fwd_edges_g{next_gen}.bin"),
            rev_off: format!("csr_rev_off_g{next_gen}.bin"),
            rev_edges: format!("csr_rev_edges_g{next_gen}.bin"),
        };

        write_atomic_file_synced(root, &new_ptr.fwd_off, &fwd_off_bytes)?;
        write_atomic_file_synced(root, &new_ptr.fwd_edges, &fwd_edges)?;
        write_atomic_file_synced(root, &new_ptr.rev_off, &rev_off_bytes)?;
        write_atomic_file_synced(root, &new_ptr.rev_edges, &rev_edges)?;
        write_atomic_file_synced(root, &new_ptr.csr_meta, &meta)?;

        let new_disk = CsrDisk {
            num_nodes,
            num_fwd_edges: total_fwd as u64,
            _num_rev_edges: total_rev as u64,
            fwd_off: Arc::new(File::open(root.join(&new_ptr.fwd_off))?),
            fwd_edges: Arc::new(File::open(root.join(&new_ptr.fwd_edges))?),
            rev_off: Arc::new(File::open(root.join(&new_ptr.rev_off))?),
            rev_edges: Arc::new(File::open(root.join(&new_ptr.rev_edges))?),
        };
        Ok((prev_ptr, new_ptr, new_disk))
    }

    fn unlink_superseded_generation(root: &Path, prev_ptr: Option<CsrGenPointer>) -> io::Result<()> {
        if let Some(old) = prev_ptr {
            for f in [
                old.csr_meta,
                old.fwd_off,
                old.fwd_edges,
                old.rev_off,
                old.rev_edges,
                active_deltas_filename(old.generation),
            ] {
                let _ = std::fs::remove_file(root.join(f));
            }
        }
        for legacy in [
            "csr_meta.bin",
            "csr_fwd_off.bin",
            "csr_fwd_edges.bin",
            "csr_rev_off.bin",
            "csr_rev_edges.bin",
            "csr_deltas.bin",
            CSR_LINKS_FILE,
        ] {
            let p = root.join(legacy);
            let _ = remove_file_if_exists(&p);
        }
        sync_dir_path(root)
    }

    fn build_with_state(
        root: impl AsRef<Path>,
        num_nodes: u32,
        edges: &[(u32, u32, LinkKind)],
        initial_deltas: Option<&CsrDeltaState>,
        initial_links: Option<&LinkProvenanceState>,
    ) -> io::Result<Self> {
        let root = root.as_ref();
        let (prev_ptr, new_ptr, _disk) = Self::write_generation_data_files(root, num_nodes, edges)?;
        let empty_deltas = CsrDeltaState::default();
        let empty_links = LinkProvenanceState::default();
        let deltas_ref = initial_deltas.unwrap_or(&empty_deltas);
        let links_ref = initial_links.unwrap_or(&empty_links);
        let deltas_name = active_deltas_filename(new_ptr.generation);
        match Self::encode_deltas_and_links_v2(deltas_ref, links_ref)? {
            Some(buf) => {
                write_atomic_file_synced(root, &deltas_name, &buf)?;
            }
            None => {
                if remove_file_if_exists(&root.join(&deltas_name))? {
                    sync_dir_path(root)?;
                }
            }
        }
        let ptr_bytes = serde_json::to_vec(&new_ptr)
            .map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(root, CSR_GEN_FILE, &ptr_bytes)?;
        Self::unlink_superseded_generation(root, prev_ptr)?;
        Self::open_or_empty(root)
    }

    pub fn build(
        root: impl AsRef<Path>,
        num_nodes: u32,
        edges: &[(u32, u32, LinkKind)],
    ) -> io::Result<Self> {
        Self::build_with_state(root, num_nodes, edges, None, None)
    }

    pub fn disk_bytes(&self) -> u64 {
        if let Ok((_, m, fo, fe, ro, re)) = active_csr_paths(&self.root) {
            [m, fo, fe, ro, re]
                .iter()
                .map(|p| std::fs::metadata(p).map(|md| md.len()).unwrap_or(0))
                .sum()
        } else {
            0
        }
    }

    pub fn is_deltas_dirty(&self) -> bool {
        self.deltas_dirty.load(Ordering::Acquire)
            || self.dirty_gen.load(Ordering::Acquire) != self.persisted_gen.load(Ordering::Acquire)
    }

    fn encode_deltas_and_links_v2(
        st: &CsrDeltaState,
        ls: &LinkProvenanceState,
    ) -> io::Result<Option<Vec<u8>>> {
        let mut adds: Vec<(u32, u32, u8)> = Vec::new();
        for (&src, list) in &st.added_fwd {
            for e in list {
                adds.push((src, e.neighbor, e.kind as u8));
            }
        }
        let links_json = if ls.entries.is_empty() {
            Vec::new()
        } else {
            let rows: Vec<PersistedLinkRow> = ls
                .entries
                .iter()
                .map(|l| PersistedLinkRow {
                    src_slot: l.src_slot,
                    dst_slot: l.dst_slot,
                    link_type: l.link_type.clone(),
                    provenance: l.provenance.as_str().to_string(),
                })
                .collect();
            serde_json::to_vec(&rows).map_err(|e| io::Error::other(e.to_string()))?
        };
        if adds.is_empty()
            && st.removed.is_empty()
            && st.purged_slots.is_empty()
            && links_json.is_empty()
        {
            return Ok(None);
        }
        let n_add = u32::try_from(adds.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "csr_deltas n_add overflow"))?;
        let n_rem = u32::try_from(st.removed.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "csr_deltas n_rem overflow"))?;
        let n_prg = u32::try_from(st.purged_slots.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "csr_deltas n_prg overflow"))?;
        let n_links = u32::try_from(links_json.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "csr_deltas links_json overflow"))?;
        let mut buf = Vec::with_capacity(
            24 + adds.len() * 9 + st.removed.len() * 9 + st.purged_slots.len() * 4 + links_json.len(),
        );
        buf.extend_from_slice(CSR_DELTAS_V2_MAGIC);
        buf.extend_from_slice(&n_add.to_le_bytes());
        buf.extend_from_slice(&n_rem.to_le_bytes());
        buf.extend_from_slice(&n_prg.to_le_bytes());
        buf.extend_from_slice(&n_links.to_le_bytes());
        for (s, d, k) in adds {
            buf.extend_from_slice(&s.to_le_bytes());
            buf.extend_from_slice(&d.to_le_bytes());
            buf.push(k);
        }
        for &(s, d, k) in &st.removed {
            buf.extend_from_slice(&s.to_le_bytes());
            buf.extend_from_slice(&d.to_le_bytes());
            buf.push(k);
        }
        for &p in &st.purged_slots {
            buf.extend_from_slice(&p.to_le_bytes());
        }
        buf.extend_from_slice(&links_json);
        Ok(Some(buf))
    }

    /// Atomically persists uncompacted CSR overlay edges AND 2D link provenance rows together
    /// inside one generation-bound `csr_deltas_g{gen}.bin` file before WAL checkpoint.
    /// Releases `self.deltas` / `self.link_store` read locks BEFORE filesystem I/O & `fsync`,
    /// and clears `deltas_dirty` ONLY AFTER write + fsync + atomic rename + parent dir fsync succeed!
    pub fn persist_deltas(&self) -> io::Result<()> {
        let _pl = self.persist_lock.lock().unwrap();
        if !self.is_deltas_dirty() {
            return Ok(());
        }
        let (cur_disk_gen, snap_gen, buf_opt): (u64, u64, Option<Vec<u8>>) = {
            let ls = self.link_store.read().unwrap();
            let st = self.deltas.read().unwrap();
            let cur_disk_gen = self.disk_gen.load(Ordering::Acquire);
            let cur_gen = self.dirty_gen.load(Ordering::Acquire);
            let buf = Self::encode_deltas_and_links_v2(&st, &ls)?;
            (cur_disk_gen, cur_gen, buf)
        };
        let deltas_name = active_deltas_filename(cur_disk_gen);
        let dst = self.root.join(&deltas_name);
        match buf_opt {
            None => {
                if remove_file_if_exists(&dst)? {
                    sync_dir_path(&self.root)?;
                }
            }
            Some(buf) => {
                write_atomic_file_synced(&self.root, &deltas_name, &buf)?;
            }
        }
        let legacy_links_dst = self.root.join(CSR_LINKS_FILE);
        if remove_file_if_exists(&legacy_links_dst)? {
            sync_dir_path(&self.root)?;
        }
        self.persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
        {
            let _st = self.deltas.read().unwrap();
            if self.dirty_gen.load(Ordering::Acquire) == snap_gen {
                self.deltas_dirty.store(false, Ordering::Release);
            }
        }
        Ok(())
    }

    fn decode_links_json(raw: &[u8]) -> io::Result<LinkProvenanceState> {
        if raw.is_empty() {
            return Ok(LinkProvenanceState::default());
        }
        let rows: Vec<PersistedLinkRow> = serde_json::from_slice(raw).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {CSR_LINKS_FILE}: {e}"),
            )
        })?;
        let mut entries = BTreeSet::new();
        for row in rows {
            let link = LinkIdentity::new(row.src_slot, row.dst_slot, row.link_type, row.provenance)
                .map_err(|e| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("invalid row in {CSR_LINKS_FILE}: {e}"),
                    )
                })?;
            entries.insert(link);
        }
        Ok(LinkProvenanceState::from_entries(entries))
    }

    fn load_deltas_and_links_file(
        deltas_path: &Path,
        legacy_links_path: &Path,
    ) -> io::Result<(CsrDeltaState, LinkProvenanceState)> {
        let Some(raw) = read_regular_optional_file(deltas_path)? else {
            let ls = match read_regular_optional_file(legacy_links_path)? {
                Some(lraw) => Self::decode_links_json(&lraw)?,
                None => LinkProvenanceState::default(),
            };
            return Ok((CsrDeltaState::default(), ls));
        };
        let mut st = CsrDeltaState::default();
        let (n_add, n_rem, n_prg, links_len, mut pos, is_v2) =
            if raw.len() >= 24 && &raw[0..8] == CSR_DELTAS_V2_MAGIC {
                let n_add = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
                let n_rem = u32::from_le_bytes(raw[12..16].try_into().unwrap()) as usize;
                let n_prg = u32::from_le_bytes(raw[16..20].try_into().unwrap()) as usize;
                let links_len = u32::from_le_bytes(raw[20..24].try_into().unwrap()) as usize;
                (n_add, n_rem, n_prg, links_len, 24_usize, true)
            } else {
                if raw.len() < 12 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "truncated csr_deltas.bin header",
                    ));
                }
                let n_add = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
                let n_rem = u32::from_le_bytes(raw[4..8].try_into().unwrap()) as usize;
                let n_prg = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
                (n_add, n_rem, n_prg, 0_usize, 12_usize, false)
            };
        let expected_len = pos
            .checked_add(n_add.checked_mul(9).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "csr_deltas.bin n_add overflow")
            })?)
            .and_then(|v| v.checked_add(n_rem.checked_mul(9)?))
            .and_then(|v| v.checked_add(n_prg.checked_mul(4)?))
            .and_then(|v| v.checked_add(links_len))
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "csr_deltas.bin length overflow")
            })?;
        if raw.len() != expected_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt/truncated csr_deltas.bin: len={} expected={expected_len}",
                    raw.len()
                ),
            ));
        }
        for _ in 0..n_add {
            let s = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            let d = u32::from_le_bytes(raw[pos + 4..pos + 8].try_into().unwrap());
            let k = match raw[pos + 8] {
                1 => LinkKind::WikiLink,
                2 => LinkKind::Mention,
                3 => LinkKind::RelatesTo,
                4 => LinkKind::Supersedes,
                _ => LinkKind::Other,
            };
            pos += 9;
            st.added_fwd.entry(s).or_default().push(CsrEdge { neighbor: d, kind: k });
            st.added_rev.entry(d).or_default().push(CsrEdge { neighbor: s, kind: k });
        }
        for _ in 0..n_rem {
            let s = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            let d = u32::from_le_bytes(raw[pos + 4..pos + 8].try_into().unwrap());
            let k = raw[pos + 8];
            pos += 9;
            st.removed.insert((s, d, k));
        }
        for _ in 0..n_prg {
            let p = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            pos += 4;
            st.purged_slots.insert(p);
        }
        let ls = if is_v2 {
            Self::decode_links_json(&raw[pos..])?
        } else {
            match read_regular_optional_file(legacy_links_path)? {
                Some(lraw) => Self::decode_links_json(&lraw)?,
                None => LinkProvenanceState::default(),
            }
        };
        Ok((st, ls))
    }

    /// Inserts a 2D orthogonal link identity `(src_slot, dst_slot, link_type, provenance)`.
    /// Increments the CSR provenance refcount for `(src_slot, dst_slot, link_kind_for_type(&link_type))`
    /// and emits a CSR `Add` delta strictly on the `0 -> 1` transition.
    pub fn add_link(&self, link: LinkIdentity) -> bool {
        let mut ls = self.link_store.write().unwrap();
        if !ls.entries.insert(link.clone()) {
            return false;
        }
        let kind = link_kind_for_type(&link.link_type);
        let key = (link.src_slot, link.dst_slot, kind as u8);
        let rc = ls.csr_refcounts.entry(key).or_insert(0);
        *rc += 1;
        if *rc == 1 {
            let mut st = self.deltas.write().unwrap();
            LinkProvenanceState::apply_edge_delta_locked(
                &mut st,
                &PackedEdgeDelta {
                    src_slot: link.src_slot,
                    dst_slot: link.dst_slot,
                    kind,
                    op: EdgeDeltaOp::Add,
                },
            );
        }
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.deltas_dirty.store(true, Ordering::Release);
        true
    }

    /// Removes every link identity between `(src_slot, dst_slot)` matching both orthogonal axes of
    /// `selector` (`LinkTypeFilter` x `LinkSourceFilter`). Decrements CSR provenance refcounts and
    /// emits a CSR `Remove` delta ONLY when a `(src_slot, dst_slot, kind)` refcount reaches zero.
    pub fn remove_links(
        &self,
        src_slot: u32,
        dst_slot: u32,
        selector: &LinkDeleteSelector,
    ) -> usize {
        let mut ls = self.link_store.write().unwrap();
        let to_remove: Vec<LinkIdentity> = ls
            .entries
            .iter()
            .filter(|l| {
                l.src_slot == src_slot
                    && l.dst_slot == dst_slot
                    && selector.matches(&l.link_type, l.provenance.as_str())
            })
            .cloned()
            .collect();
        if to_remove.is_empty() {
            return 0;
        }
        let mut csr_removals: Vec<PackedEdgeDelta> = Vec::new();
        for link in &to_remove {
            ls.entries.remove(link);
            let kind = link_kind_for_type(&link.link_type);
            let key = (link.src_slot, link.dst_slot, kind as u8);
            if let Some(rc) = ls.csr_refcounts.get_mut(&key) {
                *rc = rc.saturating_sub(1);
                if *rc == 0 {
                    ls.csr_refcounts.remove(&key);
                    csr_removals.push(PackedEdgeDelta {
                        src_slot: link.src_slot,
                        dst_slot: link.dst_slot,
                        kind,
                        op: EdgeDeltaOp::Remove,
                    });
                }
            }
        }
        if !csr_removals.is_empty() {
            let mut st = self.deltas.write().unwrap();
            for d in &csr_removals {
                LinkProvenanceState::apply_edge_delta_locked(&mut st, d);
            }
        }
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.deltas_dirty.store(true, Ordering::Release);
        to_remove.len()
    }

    /// Raw string-boundary link removal parsed fail-closed via `LinkDeleteSelector::from_raw`:
    /// rejects whitespace-only `link_type`, empty/whitespace `provenance`, and unconfirmed
    /// unscoped bulk deletions (`None, None, false`) with `ContractError::InvalidArgument`.
    pub fn remove_links_raw(
        &self,
        src_slot: u32,
        dst_slot: u32,
        link_type: Option<&str>,
        provenance: Option<&str>,
        allow_unscoped_bulk: bool,
    ) -> Result<usize, ContractError> {
        let selector = LinkDeleteSelector::from_raw(link_type, provenance, allow_unscoped_bulk)?;
        Ok(self.remove_links(src_slot, dst_slot, &selector))
    }

    /// Lists active link identities between `(src_slot, dst_slot)` matching `selector`.
    pub fn links_between(
        &self,
        src_slot: u32,
        dst_slot: u32,
        selector: &LinkDeleteSelector,
    ) -> Vec<LinkIdentity> {
        let ls = self.link_store.read().unwrap();
        ls.entries
            .iter()
            .filter(|l| {
                l.src_slot == src_slot
                    && l.dst_slot == dst_slot
                    && selector.matches(&l.link_type, l.provenance.as_str())
            })
            .cloned()
            .collect()
    }

    /// Returns the active provenance reference count backing CSR edge `(src_slot, dst_slot, kind)`.
    pub fn provenance_refcount(&self, src_slot: u32, dst_slot: u32, kind: LinkKind) -> usize {
        self.link_store
            .read()
            .unwrap()
            .csr_refcounts
            .get(&(src_slot, dst_slot, kind as u8))
            .copied()
            .unwrap_or(0)
    }

    pub fn apply_deltas(&self, deltas: &[PackedEdgeDelta]) {
        if deltas.is_empty() {
            return;
        }
        let mut st = self.deltas.write().unwrap();
        for d in deltas {
            LinkProvenanceState::apply_edge_delta_locked(&mut st, d);
        }
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.deltas_dirty.store(true, Ordering::Release);
    }

    pub fn mark_slot_purged(&self, slot: u32) {
        let mut ls = self.link_store.write().unwrap();
        ls.entries
            .retain(|l| l.src_slot != slot && l.dst_slot != slot);
        ls.csr_refcounts
            .retain(|&(s, d, _), _| s != slot && d != slot);
        let mut st = self.deltas.write().unwrap();
        if let Some(journal) = st.compaction_journal.as_mut() {
            journal.push(CsrCompactionOp::Purge(slot));
        }
        st.apply_purge_locked(slot);
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.deltas_dirty.store(true, Ordering::Release);
    }

    fn read_disk_range(off_file: &File, edge_file: &File, node: u32, num_nodes: u32) -> io::Result<Vec<CsrEdge>> {
        if node >= num_nodes {
            return Ok(Vec::new());
        }
        let mut off_buf = [0_u8; 8];
        off_file.read_exact_at(&mut off_buf, u64::from(node) * 4)?;
        let start = u32::from_le_bytes([off_buf[0], off_buf[1], off_buf[2], off_buf[3]]) as usize;
        let end = u32::from_le_bytes([off_buf[4], off_buf[5], off_buf[6], off_buf[7]]) as usize;
        if end <= start {
            return Ok(Vec::new());
        }
        let edge_file_len = edge_file.metadata()?.len();
        let start_bytes = (start as u64)
            .checked_mul(CsrEdge::ENCODED_BYTES as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr start offset overflow"))?;
        let end_bytes = (end as u64)
            .checked_mul(CsrEdge::ENCODED_BYTES as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr end offset overflow"))?;
        let count = end - start;
        let raw_len = count
            .checked_mul(CsrEdge::ENCODED_BYTES)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr edge slice overflow"))?;
        if end_bytes > edge_file_len || raw_len > 256 * 1024 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt CSR edge range exceeds edge_file length",
            ));
        }
        let mut raw = vec![0_u8; raw_len];
        edge_file.read_exact_at(&mut raw, start_bytes)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.as_chunks::<{ CsrEdge::ENCODED_BYTES }>().0 {
            out.push(CsrEdge::decode(chunk));
        }
        Ok(out)
    }

    pub fn backlinks(
        &self,
        dst_slot: u32,
        kind_filter: Option<LinkKind>,
        snap: &ConsistentSnapshot,
    ) -> io::Result<Vec<CsrEdge>> {
        if snap.wal_tail_mask.is_deleted_or_purged(dst_slot) {
            return Ok(Vec::new());
        }
        let (mut out, delta) = {
            let dguard = self.disk.read().unwrap();
            let disk_edges = if let Some(d) = dguard.as_ref() {
                Self::read_disk_range(&d.rev_off, &d.rev_edges, dst_slot, d.num_nodes)?
            } else {
                Vec::new()
            };
            let delta = self.deltas.read().unwrap();
            (disk_edges, delta)
        };
        // delta.purged_slots masks ONLY pre-purge on-disk CSR edges; post-purge edges
        // recorded in delta.added_rev or snap.wal_tail_mask on a reused slot survive.
        if delta.purged_slots.contains(&dst_slot) {
            out.clear();
        } else if !delta.removed.is_empty() || !delta.purged_slots.is_empty() {
            out.retain(|e| {
                !delta.removed.contains(&(e.neighbor, dst_slot, e.kind as u8))
                    && !delta.purged_slots.contains(&e.neighbor)
            });
        }
        if let Some(adds) = delta.added_rev.get(&dst_slot) {
            out.extend_from_slice(adds);
        }
        if !delta.removed.is_empty() {
            out.retain(|e| !delta.removed.contains(&(e.neighbor, dst_slot, e.kind as u8)));
        }
        drop(delta);

        let mut tail_removed: HashSet<(u32, u8)> = HashSet::new();
        let mut tail_added: Vec<CsrEdge> = Vec::new();
        for ed in &snap.wal_tail_mask.edge_deltas {
            if ed.dst_slot == dst_slot {
                match ed.op {
                    EdgeDeltaOp::Add => {
                        tail_removed.remove(&(ed.src_slot, ed.kind as u8));
                        tail_added.push(CsrEdge {
                            neighbor: ed.src_slot,
                            kind: ed.kind,
                        });
                    }
                    EdgeDeltaOp::Remove => {
                        tail_removed.insert((ed.src_slot, ed.kind as u8));
                        tail_added.retain(|e| !(e.neighbor == ed.src_slot && e.kind == ed.kind));
                    }
                }
            }
        }
        if !tail_removed.is_empty() {
            out.retain(|e| !tail_removed.contains(&(e.neighbor, e.kind as u8)));
        }
        out.extend(tail_added);

        if kind_filter.is_some() || !snap.wal_tail_mask.deleted_or_purged_slots.is_empty() {
            out.retain(|e| {
                if let Some(kf) = kind_filter
                    && e.kind != kf
                {
                    return false;
                }
                if snap.wal_tail_mask.is_deleted_or_purged(e.neighbor) {
                    return false;
                }
                true
            });
        }
        if out.len() > 1 {
            let mut seen: HashSet<(u32, u8)> = HashSet::with_capacity(out.len());
            out.retain(|e| seen.insert((e.neighbor, e.kind as u8)));
        }
        Ok(out)
    }

    pub fn outlinks(
        &self,
        src_slot: u32,
        kind_filter: Option<LinkKind>,
        snap: &ConsistentSnapshot,
    ) -> io::Result<Vec<CsrEdge>> {
        if snap.wal_tail_mask.is_deleted_or_purged(src_slot) {
            return Ok(Vec::new());
        }
        let (mut out, delta) = {
            let dguard = self.disk.read().unwrap();
            let disk_edges = if let Some(d) = dguard.as_ref() {
                Self::read_disk_range(&d.fwd_off, &d.fwd_edges, src_slot, d.num_nodes)?
            } else {
                Vec::new()
            };
            let delta = self.deltas.read().unwrap();
            (disk_edges, delta)
        };
        // delta.purged_slots masks ONLY pre-purge on-disk CSR edges; post-purge edges
        // recorded in delta.added_fwd or snap.wal_tail_mask on a reused slot survive.
        if delta.purged_slots.contains(&src_slot) {
            out.clear();
        } else if !delta.removed.is_empty() || !delta.purged_slots.is_empty() {
            out.retain(|e| {
                !delta.removed.contains(&(src_slot, e.neighbor, e.kind as u8))
                    && !delta.purged_slots.contains(&e.neighbor)
            });
        }
        if let Some(adds) = delta.added_fwd.get(&src_slot) {
            out.extend_from_slice(adds);
        }
        if !delta.removed.is_empty() {
            out.retain(|e| !delta.removed.contains(&(src_slot, e.neighbor, e.kind as u8)));
        }
        drop(delta);

        let mut tail_removed: HashSet<(u32, u8)> = HashSet::new();
        let mut tail_added: Vec<CsrEdge> = Vec::new();
        for ed in &snap.wal_tail_mask.edge_deltas {
            if ed.src_slot == src_slot {
                match ed.op {
                    EdgeDeltaOp::Add => {
                        tail_removed.remove(&(ed.dst_slot, ed.kind as u8));
                        tail_added.push(CsrEdge {
                            neighbor: ed.dst_slot,
                            kind: ed.kind,
                        });
                    }
                    EdgeDeltaOp::Remove => {
                        tail_removed.insert((ed.dst_slot, ed.kind as u8));
                        tail_added.retain(|e| !(e.neighbor == ed.dst_slot && e.kind == ed.kind));
                    }
                }
            }
        }
        if !tail_removed.is_empty() {
            out.retain(|e| !tail_removed.contains(&(e.neighbor, e.kind as u8)));
        }
        out.extend(tail_added);

        out.retain(|e| {
            if let Some(kf) = kind_filter
                && e.kind != kf
            {
                return false;
            }
            if snap.wal_tail_mask.is_deleted_or_purged(e.neighbor) {
                return false;
            }
            true
        });
        if out.len() > 1 {
            let mut seen: HashSet<(u32, u8)> = HashSet::with_capacity(out.len());
            out.retain(|e| seen.insert((e.neighbor, e.kind as u8)));
        }
        Ok(out)
    }

    pub fn check_supersedes_acyclic(
        &self,
        src_slot: u32,
        dst_slot: u32,
        snap: &ConsistentSnapshot,
    ) -> io::Result<bool> {
        let single = [PackedEdgeDelta {
            src_slot,
            dst_slot,
            kind: LinkKind::Supersedes,
            op: EdgeDeltaOp::Add,
        }];
        self.check_supersedes_batch_acyclic(&single, snap)
    }

    /// Validates an entire batch of `PackedEdgeDelta` mutations atomically against the resulting
    /// Supersedes graph (`(existing - batch_removed) U batch_added`). Exhaustive with cycle-safe
    /// visited tracking and strictly fail-closed if `MAX_VISITED_NODES` is reached.
    pub fn check_supersedes_batch_acyclic(
        &self,
        deltas: &[PackedEdgeDelta],
        snap: &ConsistentSnapshot,
    ) -> io::Result<bool> {
        let mut batch_adds: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut batch_rems: HashSet<(u32, u32)> = HashSet::new();

        for d in deltas {
            if d.kind != LinkKind::Supersedes {
                continue;
            }
            match d.op {
                EdgeDeltaOp::Remove => {
                    batch_rems.insert((d.src_slot, d.dst_slot));
                    if let Some(v) = batch_adds.get_mut(&d.src_slot) {
                        v.retain(|&dst| dst != d.dst_slot);
                    }
                }
                EdgeDeltaOp::Add => {
                    if d.src_slot == d.dst_slot {
                        return Ok(false);
                    }
                    let mut q = VecDeque::new();
                    let mut visited = HashSet::new();
                    q.push_back(d.dst_slot);
                    visited.insert(d.dst_slot);
                    while let Some(cur) = q.pop_front() {
                        if visited.len() >= MAX_VISITED_NODES {
                            return Ok(false);
                        }
                        for e in self.outlinks(cur, Some(LinkKind::Supersedes), snap)? {
                            if batch_rems.contains(&(cur, e.neighbor)) {
                                continue;
                            }
                            if e.neighbor == d.src_slot {
                                return Ok(false);
                            }
                            if visited.insert(e.neighbor) {
                                q.push_back(e.neighbor);
                            }
                        }
                        if let Some(extra) = batch_adds.get(&cur) {
                            for &next in extra {
                                if next == d.src_slot {
                                    return Ok(false);
                                }
                                if visited.insert(next) {
                                    q.push_back(next);
                                }
                            }
                        }
                    }
                    batch_rems.remove(&(d.src_slot, d.dst_slot));
                    let entry = batch_adds.entry(d.src_slot).or_default();
                    if !entry.contains(&d.dst_slot) {
                        entry.push(d.dst_slot);
                    }
                }
            }
        }
        Ok(true)
    }

    pub fn compact_contraction(&self, min_nodes: u32) -> io::Result<u64> {
        struct CompactionJournalGuard<'a> {
            deltas: &'a RwLock<CsrDeltaState>,
            armed: bool,
        }
        impl Drop for CompactionJournalGuard<'_> {
            fn drop(&mut self) {
                if self.armed
                    && let Ok(mut d) = self.deltas.write()
                {
                    d.compaction_journal = None;
                }
            }
        }

        let _compact_guard = self.compact_lock.lock().unwrap();
        let mut all_edges: Vec<(u32, u32, LinkKind)> = Vec::new();
        let mut max_node = min_nodes;
        let (added_fwd, removed, purged) = {
            let mut d = self.deltas.write().unwrap();
            d.compaction_journal = Some(Vec::new());
            (
                d.added_fwd.clone(),
                d.removed.clone(),
                d.purged_slots.clone(),
            )
        };
        let mut journal_guard = CompactionJournalGuard {
            deltas: &self.deltas,
            armed: true,
        };

        {
            let dguard = self.disk.read().unwrap();
            if let Some(d) = dguard.as_ref() {
                max_node = max_node.max(d.num_nodes);
                let off_bytes = (d.num_nodes as usize)
                    .checked_add(1)
                    .and_then(|v| v.checked_mul(4))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr off_raw overflow"))?;
                let edge_bytes = usize::try_from(d.num_fwd_edges)
                    .ok()
                    .and_then(|v| v.checked_mul(CsrEdge::ENCODED_BYTES))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "csr edges_raw overflow"))?;
                if (off_bytes as u64) > d.fwd_off.metadata()?.len()
                    || (edge_bytes as u64) > d.fwd_edges.metadata()?.len()
                    || edge_bytes > 512 * 1024 * 1024
                {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "corrupt CSR disk buffers exceed file lengths",
                    ));
                }
                let mut off_raw = vec![0_u8; off_bytes];
                d.fwd_off.read_exact_at(&mut off_raw, 0)?;
                let mut edges_raw = vec![0_u8; edge_bytes];
                if !edges_raw.is_empty() {
                    d.fwd_edges.read_exact_at(&mut edges_raw, 0)?;
                }
                all_edges.reserve((d.num_fwd_edges as usize).min(1_000_000));
                let mut seen_edges: HashSet<(u32, u32, u8)> =
                    HashSet::with_capacity((d.num_fwd_edges as usize).min(1_000_000));
                for src in 0..d.num_nodes {
                    if purged.contains(&src) {
                        continue;
                    }
                    let o0 = (src as usize) * 4;
                    let start = u32::from_le_bytes(off_raw[o0..o0 + 4].try_into().unwrap()) as usize;
                    let end = u32::from_le_bytes(off_raw[o0 + 4..o0 + 8].try_into().unwrap()) as usize;
                    if end < start
                        || end
                            .checked_mul(CsrEdge::ENCODED_BYTES)
                            .is_none_or(|eb| eb > edges_raw.len())
                    {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "corrupt CSR node offset range out of bounds",
                        ));
                    }
                    for idx in start..end {
                        let eo = idx * 5;
                        let e = CsrEdge::decode(edges_raw[eo..eo + 5].try_into().unwrap());
                        if !purged.contains(&e.neighbor)
                            && !removed.contains(&(src, e.neighbor, e.kind as u8))
                            && seen_edges.insert((src, e.neighbor, e.kind as u8))
                        {
                            all_edges.push((src, e.neighbor, e.kind));
                        }
                    }
                }
            }
        }

        let mut seen_all: HashSet<(u32, u32, u8)> =
            all_edges.iter().map(|&(s, d, k)| (s, d, k as u8)).collect();
        // added_fwd only holds post-purge edges (apply_purge_locked removes pre-purge adds),
        // so edges added on reused slots survive compaction while pre-purge disk edges were dropped above.
        for (src, vec) in added_fwd {
            max_node = max_node.max(src + 1);
            for e in vec {
                if !removed.contains(&(src, e.neighbor, e.kind as u8))
                    && seen_all.insert((src, e.neighbor, e.kind as u8))
                {
                    max_node = max_node.max(e.neighbor + 1);
                    all_edges.push((src, e.neighbor, e.kind));
                }
            }
        }

        let live_count = all_edges.len() as u64;
        // Write the new generation's immutable CSR files out-of-lock, WITHOUT yet committing
        // csr_gen.json or unlinking the previous generation's files.
        let (prev_ptr, new_ptr, new_disk) =
            Self::write_generation_data_files(&self.root, max_node, &all_edges)?;
        let new_disk_gen = new_ptr.generation;
        {
            // Strict lock hierarchy: compact_lock -> persist_lock -> disk -> link_store -> deltas.
            // Serializes with persist_deltas() so no concurrent call can recreate an orphaned
            // csr_deltas_g{old}.bin after unlink, and commits next-gen deltas+links BEFORE
            // atomically swapping csr_gen.json.
            let _pl = self.persist_lock.lock().unwrap();
            {
                let mut disk_w = self.disk.write().unwrap();
                let ls = self.link_store.read().unwrap();
                let mut d = self.deltas.write().unwrap();
                let mut next_deltas = CsrDeltaState::default();
                if let Some(ref ops) = d.compaction_journal {
                    for op in ops {
                        match op {
                            CsrCompactionOp::Delta(delta) => {
                                LinkProvenanceState::apply_edge_delta_locked(&mut next_deltas, delta);
                            }
                            CsrCompactionOp::Purge(slot) => {
                                next_deltas.apply_purge_locked(*slot);
                            }
                        }
                    }
                }
                let next_deltas_name = active_deltas_filename(new_disk_gen);
                match Self::encode_deltas_and_links_v2(&next_deltas, &ls)? {
                    Some(buf) => {
                        write_atomic_file_synced(&self.root, &next_deltas_name, &buf)?;
                    }
                    None => {
                        if remove_file_if_exists(&self.root.join(&next_deltas_name))? {
                            sync_dir_path(&self.root)?;
                        }
                    }
                }
                let ptr_bytes = serde_json::to_vec(&new_ptr)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                write_atomic_file_synced(&self.root, CSR_GEN_FILE, &ptr_bytes)?;

                self.disk_gen.store(new_disk_gen, Ordering::Release);
                *disk_w = Some(new_disk);
                *d = next_deltas;
                journal_guard.armed = false;
                let snap_gen = self.dirty_gen.fetch_add(1, Ordering::AcqRel) + 1;
                self.persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
                self.deltas_dirty.store(false, Ordering::Release);
            }
            Self::unlink_superseded_generation(&self.root, prev_ptr)?;
        }
        Ok(live_count)
    }

    /// Rebuilds the disposable reverse CSR index (`csr_rev_off.bin`, `csr_rev_edges.bin`)
    /// and compacted forward CSR directly from authoritative `csr_fwd_*` + `csr_deltas.bin`,
    /// excluding all removed edges and purged slots.
    pub fn rebuild_from_authoritative(
        root: &Path,
        min_nodes: u32,
        extra_purged: &HashSet<u32>,
    ) -> io::Result<u64> {
        let mut all_edges: Vec<(u32, u32, LinkKind)> = Vec::new();
        let mut seen_edges: HashSet<(u32, u32, u8)> = HashSet::new();
        let (ptr_opt, meta_path, fwd_off_path, fwd_edges_path, _, _) = active_csr_paths(root)?;
        let cur_gen = ptr_opt.as_ref().map(|p| p.generation).unwrap_or(0);
        let deltas_path = root.join(active_deltas_filename(cur_gen));
        let (deltas, mut link_store) =
            Self::load_deltas_and_links_file(&deltas_path, &root.join(CSR_LINKS_FILE))?;
        let mut disk_purged: HashSet<u32> = deltas.purged_slots.clone();
        disk_purged.extend(extra_purged.iter().copied());
        let mut max_node = min_nodes;

        let meta_exists = path_exists_no_symlink(&meta_path)?;
        let fwd_off_exists = path_exists_no_symlink(&fwd_off_path)?;
        let fwd_edges_exists = path_exists_no_symlink(&fwd_edges_path)?;
        let any_csr_present =
            ptr_opt.is_some() || meta_exists || fwd_off_exists || fwd_edges_exists;
        if any_csr_present {
            if !meta_exists || !fwd_off_exists || !fwd_edges_exists {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "missing required authoritative CSR file during rebuild",
                ));
            }
            let hdr = std::fs::read(&meta_path)?;
            if hdr.len() < 28 || &hdr[0..8] != CSR_MAGIC {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt csr_meta header/magic during rebuild",
                ));
            }
            let num_nodes = u32::from_le_bytes(hdr[8..12].try_into().unwrap());
            let num_fwd_edges = u64::from_le_bytes(hdr[12..20].try_into().unwrap());
            max_node = max_node.max(num_nodes);
            let expected_off_len = (num_nodes as usize)
                .checked_add(1)
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "csr_fwd_off size overflow")
                })?;
            let expected_edge_len = usize::try_from(
                num_fwd_edges
                    .checked_mul(CsrEdge::ENCODED_BYTES as u64)
                    .ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidData, "csr_fwd_edges size overflow")
                    })?,
            )
            .map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "csr_fwd_edges usize overflow")
            })?;
            let off_raw = std::fs::read(&fwd_off_path)?;
            let edge_raw = std::fs::read(&fwd_edges_path)?;
            if off_raw.len() < expected_off_len || edge_raw.len() < expected_edge_len {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated CSR offset/edge files during rebuild",
                ));
            }
            for u in 0..num_nodes {
                let o0 = (u as usize) * 4;
                let start = u32::from_le_bytes(off_raw[o0..o0 + 4].try_into().unwrap()) as usize;
                let end = u32::from_le_bytes(off_raw[o0 + 4..o0 + 8].try_into().unwrap()) as usize;
                if end < start
                    || end
                        .checked_mul(CsrEdge::ENCODED_BYTES)
                        .is_none_or(|eb| eb > edge_raw.len())
                {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "corrupt CSR node offset range out of bounds during rebuild",
                    ));
                }
                if disk_purged.contains(&u) {
                    continue;
                }
                for ei in start..end {
                    let ep = ei * CsrEdge::ENCODED_BYTES;
                    let e = CsrEdge::decode(
                        edge_raw[ep..ep + CsrEdge::ENCODED_BYTES].try_into().unwrap(),
                    );
                    if !disk_purged.contains(&e.neighbor)
                        && !deltas.removed.contains(&(u, e.neighbor, e.kind as u8))
                        && seen_edges.insert((u, e.neighbor, e.kind as u8))
                    {
                        max_node = max_node.max(e.neighbor + 1);
                        all_edges.push((u, e.neighbor, e.kind));
                    }
                }
            }
        }
        // deltas.added_fwd and link_store.entries already exclude deltas.purged_slots' pre-purge
        // entries, so only caller-supplied extra_purged filter post-purge reused-slot additions.
        for (&src, vec) in &deltas.added_fwd {
            if extra_purged.contains(&src) {
                continue;
            }
            max_node = max_node.max(src + 1);
            for e in vec {
                if !extra_purged.contains(&e.neighbor)
                    && !deltas.removed.contains(&(src, e.neighbor, e.kind as u8))
                    && seen_edges.insert((src, e.neighbor, e.kind as u8))
                {
                    max_node = max_node.max(e.neighbor + 1);
                    all_edges.push((src, e.neighbor, e.kind));
                }
            }
        }
        link_store
            .entries
            .retain(|l| !extra_purged.contains(&l.src_slot) && !extra_purged.contains(&l.dst_slot));
        let pruned_links = LinkProvenanceState::from_entries(link_store.entries);
        let count = all_edges.len() as u64;
        if count > 0 || any_csr_present {
            let _rebuilt = Self::build_with_state(root, max_node, &all_edges, None, Some(&pruned_links))?;
        } else {
            let empty_deltas = CsrDeltaState::default();
            match Self::encode_deltas_and_links_v2(&empty_deltas, &pruned_links)? {
                Some(buf) => {
                    write_atomic_file_synced(root, &active_deltas_filename(cur_gen), &buf)?;
                }
                None => {
                    remove_file_if_exists(&deltas_path)?;
                }
            }
            let legacy_dp = root.join("csr_deltas.bin");
            if legacy_dp != deltas_path {
                remove_file_if_exists(&legacy_dp)?;
            }
            let lp = root.join(CSR_LINKS_FILE);
            remove_file_if_exists(&lp)?;
            sync_dir_path(root)?;
        }
        Ok(count)
    }

    pub fn live_edge_count_approx(&self) -> u64 {
        let base = self
            .disk
            .read()
            .unwrap()
            .as_ref()
            .map(|d| d.num_fwd_edges)
            .unwrap_or(0);
        let d = self.deltas.read().unwrap();
        let added: u64 = d.added_fwd.values().map(|v| v.len() as u64).sum();
        base.saturating_add(added).saturating_sub(d.removed.len() as u64)
    }
}
