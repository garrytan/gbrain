#![forbid(unsafe_code)]

use crate::meta::{
    ensure_dir_0700, open_regular_optional_file, open_regular_required_file,
    path_exists_no_symlink, read_regular_optional_file, remove_file_if_exists, sync_dir_path,
    write_atomic_file_synced,
};
use gbrain_contract::{ConsistentSnapshot, WalOp};
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, Cursor};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

pub const EMB_READY: u8 = 0;
pub const EMB_EMPTY: u8 = 1;
pub const EMB_NULL: u8 = 2;
pub const EMB_QUARANTINED: u8 = 3;
pub const EMB_PENDING: u8 = 4;

const ROARING_MAGIC: &[u8; 8] = b"GBROAR01";
const ROARING_DELTAS_MAGIC_V1: &[u8; 8] = b"GBRDEL01";
const ROARING_DELTAS_MAGIC_V2: &[u8; 8] = b"GBRDEL02";
const ROARING_DELTAS_MAGIC_V3: &[u8; 8] = b"GBRDEL03";

const KIND_LIVE_PAGES: u8 = 1;
const KIND_DELETED_PAGES: u8 = 2;
const KIND_PUBLIC_PAGES: u8 = 3;
const KIND_QUARANTINED_PAGES: u8 = 4;
const KIND_BY_TYPE: u8 = 10;
const KIND_BY_SOURCE: u8 = 11;
const KIND_BY_TAG: u8 = 12;
const KIND_BY_ACL: u8 = 13;
const KIND_EMB_STATE: u8 = 20;

/// Fixed 8-byte demand-paged page -> chunk range record (`page_chunks.bin`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PageChunkRange {
    pub first_chunk_id: u32,
    pub chunk_count: u16,
    pub flags: u16,
}

impl PageChunkRange {
    pub const ENCODED_BYTES: usize = 8;

    pub fn encode(self) -> [u8; 8] {
        let mut b = [0_u8; 8];
        b[0..4].copy_from_slice(&self.first_chunk_id.to_le_bytes());
        b[4..6].copy_from_slice(&self.chunk_count.to_le_bytes());
        b[6..8].copy_from_slice(&self.flags.to_le_bytes());
        b
    }

    pub fn decode(b: &[u8; 8]) -> Self {
        Self {
            first_chunk_id: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            chunk_count: u16::from_le_bytes([b[4], b[5]]),
            flags: u16::from_le_bytes([b[6], b[7]]),
        }
    }
}

#[derive(Debug, Default)]
pub struct RoaringBuildInput {
    pub live_pages: RoaringBitmap,
    pub deleted_pages: RoaringBitmap,
    pub public_pages: RoaringBitmap,
    pub quarantined_pages: RoaringBitmap,
    pub by_type: BTreeMap<u32, RoaringBitmap>,
    pub by_source: BTreeMap<u32, RoaringBitmap>,
    pub by_tag: BTreeMap<u32, RoaringBitmap>,
    pub by_acl: BTreeMap<u32, RoaringBitmap>,
    pub emb_states: [RoaringBitmap; 5],
    pub page_chunk_ranges: Vec<PageChunkRange>,
}

#[derive(Debug, Clone, Copy)]
struct TocEntry {
    offset: u64,
    len: u32,
}

#[derive(Debug, Default)]
struct LiveDeltaBitmaps {
    added_live: RoaringBitmap,
    removed_live: RoaringBitmap,
    added_public: RoaringBitmap,
    removed_public: RoaringBitmap,
    by_type_add: HashMap<u32, RoaringBitmap>,
    by_type_rem: HashMap<u32, RoaringBitmap>,
    slot_type_override: HashMap<u32, u32>,
    by_source_add: HashMap<u32, RoaringBitmap>,
    by_source_rem: HashMap<u32, RoaringBitmap>,
    slot_source_override: HashMap<u32, u32>,
    by_acl_add: HashMap<u32, RoaringBitmap>,
    by_acl_rem: HashMap<u32, RoaringBitmap>,
    slot_acl_override: HashMap<u32, u32>,
    acl_policy_public: HashMap<u32, bool>,
    page_chunks_overlay: HashMap<u32, PageChunkRange>,
}

static NEXT_ROARING_INSTANCE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RoaringGenPointer {
    generation: u64,
    roaring_idx: String,
    page_chunks: String,
    #[serde(default)]
    tags_auth: Option<String>,
    roaring_deltas: String,
}

fn validate_roaring_gen_filename(name: &str) -> io::Result<()> {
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
            format!("invalid filename in roaring_gen.json: {name}"),
        ));
    }
    Ok(())
}

fn load_roaring_gen_pointer(root: &Path) -> io::Result<Option<RoaringGenPointer>> {
    let ptr_path = root.join("roaring_gen.json");
    let Some(raw) = read_regular_optional_file(&ptr_path)? else {
        return Ok(None);
    };
    let ptr: RoaringGenPointer = serde_json::from_slice(&raw).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt roaring_gen.json: {e}"),
        )
    })?;
    for name in [&ptr.roaring_idx, &ptr.page_chunks, &ptr.roaring_deltas] {
        validate_roaring_gen_filename(name)?;
    }
    if let Some(ref tags) = ptr.tags_auth {
        validate_roaring_gen_filename(tags)?;
    }
    Ok(Some(ptr))
}

fn active_roaring_tags_filename(root: &Path) -> io::Result<Option<(String, bool)>> {
    if let Some(ptr) = load_roaring_gen_pointer(root)? {
        return Ok(ptr.tags_auth.map(|name| (name, true)));
    }
    Ok(Some(("page_tags_auth.json".to_string(), false)))
}

/// Demand-paged Roaring bitmap index: `open()` reads ONLY the compact TOC (~8-16 KiB -> <2 ms),
/// loading compressed Roaring bitmaps lazily via `FileExt::read_at`.
pub struct DemandRoaringIndex {
    instance_id: u64,
    root: PathBuf,
    deltas_filename: String,
    file: RwLock<Option<Arc<File>>>,
    page_chunks_file: RwLock<Option<Arc<File>>>,
    toc: RwLock<HashMap<(u8, u32), TocEntry>>,
    cache: RwLock<HashMap<(u8, u32), Arc<RoaringBitmap>>>,
    public_pages_cache: RwLock<Option<(u64, Arc<RoaringBitmap>)>>,
    deltas: RwLock<LiveDeltaBitmaps>,
    deltas_dirty: AtomicBool,
    dirty_gen: AtomicU64,
    persisted_gen: AtomicU64,
    persist_lock: Mutex<()>,
}

impl DemandRoaringIndex {
    #[inline]
    pub(crate) fn instance_id(&self) -> u64 {
        self.instance_id
    }

    #[inline]
    pub(crate) fn current_dirty_gen(&self) -> u64 {
        self.dirty_gen.load(Ordering::Acquire)
    }

    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let gen_ptr = load_roaring_gen_pointer(&root)?;
        let (path, pc_path, deltas_filename, required_tags_path, require_gen_files) =
            if let Some(ptr) = gen_ptr {
                (
                    root.join(ptr.roaring_idx),
                    root.join(ptr.page_chunks),
                    ptr.roaring_deltas,
                    ptr.tags_auth.map(|name| root.join(name)),
                    true,
                )
            } else {
                (
                    root.join("roaring_idx.bin"),
                    root.join("page_chunks.bin"),
                    "roaring_deltas.bin".to_string(),
                    None,
                    false,
                )
            };
        let mut toc = HashMap::new();
        let opened_idx = if require_gen_files {
            Some(open_regular_required_file(&path)?)
        } else {
            open_regular_optional_file(&path)?
        };
        let file = if let Some(f) = opened_idx {
            let flen = f.metadata()?.len();
            let mut hdr = [0_u8; 12];
            f.read_exact_at(&mut hdr, 0).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "truncated roaring_idx.bin header")
            })?;
            if &hdr[0..8] != ROARING_MAGIC {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt roaring_idx.bin magic",
                ));
            }
            let count = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as usize;
            let toc_bytes = count
                .checked_mul(17)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "roaring_idx.bin TOC overflow"))?;
            if 12_u64.saturating_add(toc_bytes as u64) > flen {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated roaring_idx.bin TOC",
                ));
            }
            let mut toc_buf = vec![0_u8; toc_bytes];
            f.read_exact_at(&mut toc_buf, 12)?;
            for i in 0..count {
                let o = i * 17;
                let kind = toc_buf[o];
                let key = u32::from_le_bytes(toc_buf[o + 1..o + 5].try_into().unwrap());
                let offset = u64::from_le_bytes(toc_buf[o + 5..o + 13].try_into().unwrap());
                let len = u32::from_le_bytes(toc_buf[o + 13..o + 17].try_into().unwrap());
                if offset.checked_add(u64::from(len)).is_none_or(|end| end > flen) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "roaring_idx.bin entry out of bounds",
                    ));
                }
                toc.insert((kind, key), TocEntry { offset, len });
            }
            Some(Arc::new(f))
        } else {
            None
        };

        let page_chunks_file = if require_gen_files {
            Some(Arc::new(open_regular_required_file(&pc_path)?))
        } else {
            open_regular_optional_file(&pc_path)?.map(Arc::new)
        };
        if let Some(ref tags_path) = required_tags_path {
            let _ = open_regular_required_file(tags_path)?;
        }

        let mut deltas = Self::load_deltas_file(&root.join(&deltas_filename))?;
        if path_exists_no_symlink(&root.join("acl_state.bin"))? {
            for (acl_ref, is_pub) in Policy5AclCache::load_policy_public_map(&root)? {
                deltas.acl_policy_public.entry(acl_ref).or_insert(is_pub);
            }
        }
        Ok(Self {
            instance_id: NEXT_ROARING_INSTANCE_ID.fetch_add(1, Ordering::Relaxed),
            root,
            deltas_filename,
            file: RwLock::new(file),
            page_chunks_file: RwLock::new(page_chunks_file),
            toc: RwLock::new(toc),
            cache: RwLock::new(HashMap::new()),
            public_pages_cache: RwLock::new(None),
            deltas: RwLock::new(deltas),
            deltas_dirty: AtomicBool::new(false),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
            persist_lock: Mutex::new(()),
        })
    }

    pub fn build(root: impl AsRef<Path>, input: &RoaringBuildInput) -> io::Result<Self> {
        let root = root.as_ref();
        ensure_dir_0700(root)?;
        let prev_ptr = load_roaring_gen_pointer(root)?;
        let next_gen = prev_ptr.as_ref().map(|p| p.generation + 1).unwrap_or(1);

        let mut items: Vec<(u8, u32, Vec<u8>)> = Vec::new();
        let mut push_bm = |kind: u8, key: u32, bm: &RoaringBitmap| -> io::Result<()> {
            if bm.is_empty() && kind >= 10 {
                return Ok(());
            }
            let mut buf = Vec::with_capacity(bm.serialized_size());
            bm.serialize_into(&mut buf)?;
            items.push((kind, key, buf));
            Ok(())
        };

        push_bm(KIND_LIVE_PAGES, 0, &input.live_pages)?;
        push_bm(KIND_DELETED_PAGES, 0, &input.deleted_pages)?;
        push_bm(KIND_PUBLIC_PAGES, 0, &input.public_pages)?;
        push_bm(KIND_QUARANTINED_PAGES, 0, &input.quarantined_pages)?;
        for (&k, bm) in &input.by_type {
            push_bm(KIND_BY_TYPE, k, bm)?;
        }
        for (&k, bm) in &input.by_source {
            push_bm(KIND_BY_SOURCE, k, bm)?;
        }
        for (&k, bm) in &input.by_tag {
            push_bm(KIND_BY_TAG, k, bm)?;
        }
        for (&k, bm) in &input.by_acl {
            push_bm(KIND_BY_ACL, k, bm)?;
        }
        for (st, bm) in input.emb_states.iter().enumerate() {
            push_bm(KIND_EMB_STATE, st as u32, bm)?;
        }

        let header_and_toc = 12 + items.len() * 17;
        let mut out = Vec::with_capacity(header_and_toc + 65536);
        out.extend_from_slice(ROARING_MAGIC);
        out.extend_from_slice(&(items.len() as u32).to_le_bytes());

        let mut cur_off = header_and_toc as u64;
        for (kind, key, blob) in &items {
            out.push(*kind);
            out.extend_from_slice(&key.to_le_bytes());
            out.extend_from_slice(&cur_off.to_le_bytes());
            out.extend_from_slice(&(blob.len() as u32).to_le_bytes());
            cur_off += blob.len() as u64;
        }
        for (_, _, blob) in &items {
            out.extend_from_slice(blob);
        }

        let next_idx_name = format!("roaring_idx_g{next_gen}.bin");
        let next_pc_name = format!("page_chunks_g{next_gen}.bin");
        let next_deltas_name = format!("roaring_deltas_g{next_gen}.bin");
        let next_tags_name = if !input.by_tag.is_empty() {
            Some(format!("page_tags_auth_g{next_gen}.json"))
        } else {
            None
        };

        write_atomic_file_synced(root, &next_idx_name, &out)?;

        let mut pc_buf =
            Vec::with_capacity(input.page_chunk_ranges.len() * PageChunkRange::ENCODED_BYTES);
        for r in &input.page_chunk_ranges {
            pc_buf.extend_from_slice(&r.encode());
        }
        write_atomic_file_synced(root, &next_pc_name, &pc_buf)?;
        if let Some(ref tags_name) = next_tags_name {
            let mut tag_map: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
            for (&tag_id, bm) in &input.by_tag {
                tag_map.insert(tag_id, bm.iter().collect());
            }
            let tag_json = serde_json::to_vec(&tag_map)
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_atomic_file_synced(root, tags_name, &tag_json)?;
        }
        if remove_file_if_exists(&root.join(&next_deltas_name))? {
            sync_dir_path(root)?;
        }

        let next_ptr = RoaringGenPointer {
            generation: next_gen,
            roaring_idx: next_idx_name.clone(),
            page_chunks: next_pc_name.clone(),
            tags_auth: next_tags_name.clone(),
            roaring_deltas: next_deltas_name.clone(),
        };
        let ptr_json =
            serde_json::to_vec(&next_ptr).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(root, "roaring_gen.json", &ptr_json)?;

        // Unlink legacy and superseded generation files ONLY after roaring_gen.json is durable.
        for legacy in [
            "roaring_idx.bin",
            "page_chunks.bin",
            "roaring_deltas.bin",
            "page_tags_auth.json",
        ] {
            remove_file_if_exists(&root.join(legacy))?;
        }
        if let Some(prev) = prev_ptr {
            for old_name in [prev.roaring_idx, prev.page_chunks, prev.roaring_deltas]
                .into_iter()
                .chain(prev.tags_auth)
            {
                if old_name != next_idx_name
                    && old_name != next_pc_name
                    && old_name != next_deltas_name
                    && next_tags_name.as_deref() != Some(old_name.as_str())
                {
                    remove_file_if_exists(&root.join(old_name))?;
                }
            }
        }
        sync_dir_path(root)?;

        Self::open_or_empty(root)
    }

    /// Loads persisted authoritative `by_tag` mappings for derived index rebuilds.
    pub fn load_authoritative_tags(root: &Path) -> io::Result<HashMap<u32, RoaringBitmap>> {
        let Some((tags_name, required)) = active_roaring_tags_filename(root)? else {
            return Ok(HashMap::new());
        };
        let p = root.join(&tags_name);
        let raw = if required {
            let mut f = open_regular_required_file(&p)?;
            let mut buf = Vec::new();
            io::Read::read_to_end(&mut f, &mut buf)?;
            buf
        } else {
            match read_regular_optional_file(&p)? {
                Some(raw) => raw,
                None => return Ok(HashMap::new()),
            }
        };
        let map: BTreeMap<u32, Vec<u32>> = serde_json::from_slice(&raw).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {tags_name}: {e}"),
            )
        })?;
        let mut out = HashMap::with_capacity(map.len());
        for (tag_id, slots) in map {
            let mut bm = RoaringBitmap::new();
            for s in slots {
                bm.insert(s);
            }
            out.insert(tag_id, bm);
        }
        Ok(out)
    }

    /// Removes a physically purged slot from the active authoritative tags file if present.
    pub fn purge_slot_from_authoritative_tags(root: &Path, dense_slot: u32) -> io::Result<()> {
        let Some((tags_name, required)) = active_roaring_tags_filename(root)? else {
            return Ok(());
        };
        let p = root.join(&tags_name);
        let raw = if required {
            let mut f = open_regular_required_file(&p)?;
            let mut buf = Vec::new();
            io::Read::read_to_end(&mut f, &mut buf)?;
            buf
        } else {
            match read_regular_optional_file(&p)? {
                Some(raw) => raw,
                None => return Ok(()),
            }
        };
        let mut map: BTreeMap<u32, Vec<u32>> = serde_json::from_slice(&raw).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {tags_name}: {e}"),
            )
        })?;
        let mut changed = false;
        for slots in map.values_mut() {
            let before = slots.len();
            slots.retain(|&s| s != dense_slot);
            if slots.len() != before {
                changed = true;
            }
        }
        map.retain(|_, slots| !slots.is_empty());
        if changed {
            let tag_json = serde_json::to_vec(&map)
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_atomic_file_synced(root, &tags_name, &tag_json)?;
        }
        Ok(())
    }

    pub fn disk_bytes(&self) -> u64 {
        if let Some(f) = self.file.read().unwrap().as_ref()
            && let Ok(m) = f.metadata()
        {
            return m.len();
        }
        if let Ok(Some(ptr)) = load_roaring_gen_pointer(&self.root) {
            return std::fs::metadata(self.root.join(ptr.roaring_idx))
                .map(|m| m.len())
                .unwrap_or(0);
        }
        let p = self.root.join("roaring_idx.bin");
        std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0)
    }

    fn load_disk_bitmap(&self, kind: u8, key: u32) -> io::Result<Arc<RoaringBitmap>> {
        if let Some(bm) = self.cache.read().unwrap().get(&(kind, key)) {
            return Ok(Arc::clone(bm));
        }
        let entry = self.toc.read().unwrap().get(&(kind, key)).copied();
        let bm = if let Some(e) = entry {
            let fguard = self.file.read().unwrap();
            if let Some(f) = fguard.as_ref() {
                let mut buf = vec![0_u8; e.len as usize];
                f.read_exact_at(&mut buf, e.offset)?;
                RoaringBitmap::deserialize_from(Cursor::new(&buf))?
            } else {
                RoaringBitmap::new()
            }
        } else {
            RoaringBitmap::new()
        };
        let arc = Arc::new(bm);
        self.cache.write().unwrap().insert((kind, key), Arc::clone(&arc));
        Ok(arc)
    }

    pub fn apply_wal_op(
        &self,
        op: &WalOp,
        type_id: Option<u16>,
        source_id: Option<u16>,
    ) -> io::Result<()> {
        let (disk_acl_bm, disk_live_bm, disk_quar_bm) =
            if let WalOp::UpdatePolicy { acl_ref, .. } = op {
                (
                    Some(self.load_disk_bitmap(KIND_BY_ACL, *acl_ref)?),
                    Some(self.load_disk_bitmap(KIND_LIVE_PAGES, 0)?),
                    Some(self.load_disk_bitmap(KIND_QUARANTINED_PAGES, 0)?),
                )
            } else {
                (None, None, None)
            };
        let mut d = self.deltas.write().unwrap();
        let mut mutated = true;
        match op {
            WalOp::PutPage {
                dense_slot,
                acl_ref,
                is_public_world,
                chunks,
                ..
            } => {
                let all_quarantined = !chunks.is_empty()
                    && chunks
                        .iter()
                        .all(|c| c.emb_state == crate::EMB_QUARANTINED);
                if all_quarantined {
                    d.added_live.remove(*dense_slot);
                    d.removed_live.insert(*dense_slot);
                    d.added_public.remove(*dense_slot);
                    d.removed_public.insert(*dense_slot);
                } else {
                    d.removed_live.remove(*dense_slot);
                    d.added_live.insert(*dense_slot);
                    let effective_public = *is_public_world
                        && d.acl_policy_public.get(acl_ref).copied().unwrap_or(true);
                    if effective_public {
                        d.removed_public.remove(*dense_slot);
                        d.added_public.insert(*dense_slot);
                    } else {
                        d.added_public.remove(*dense_slot);
                        d.removed_public.insert(*dense_slot);
                    }
                }
                if let Some(tid) = type_id {
                    let tid_u32 = u32::from(tid);
                    if let Some(old_tid) = d.slot_type_override.insert(*dense_slot, tid_u32)
                        && old_tid != tid_u32
                    {
                        if let Some(a) = d.by_type_add.get_mut(&old_tid) {
                            a.remove(*dense_slot);
                        }
                        d.by_type_rem.entry(old_tid).or_default().insert(*dense_slot);
                    }
                    if let Some(r) = d.by_type_rem.get_mut(&tid_u32) {
                        r.remove(*dense_slot);
                    }
                    d.by_type_add.entry(tid_u32).or_default().insert(*dense_slot);
                }
                if let Some(sid) = source_id {
                    let sid_u32 = u32::from(sid);
                    if let Some(old_sid) = d.slot_source_override.insert(*dense_slot, sid_u32)
                        && old_sid != sid_u32
                    {
                        if let Some(a) = d.by_source_add.get_mut(&old_sid) {
                            a.remove(*dense_slot);
                        }
                        d.by_source_rem
                            .entry(old_sid)
                            .or_default()
                            .insert(*dense_slot);
                    }
                    if let Some(r) = d.by_source_rem.get_mut(&sid_u32) {
                        r.remove(*dense_slot);
                    }
                    d.by_source_add
                        .entry(sid_u32)
                        .or_default()
                        .insert(*dense_slot);
                }
                if let Some(old_acl) = d.slot_acl_override.insert(*dense_slot, *acl_ref)
                    && old_acl != *acl_ref {
                        if let Some(a) = d.by_acl_add.get_mut(&old_acl) {
                            a.remove(*dense_slot);
                        }
                        d.by_acl_rem.entry(old_acl).or_default().insert(*dense_slot);
                    }
                if let Some(r) = d.by_acl_rem.get_mut(acl_ref) {
                    r.remove(*dense_slot);
                }
                d.by_acl_add.entry(*acl_ref).or_default().insert(*dense_slot);
                if let Some(first) = chunks.first() {
                    d.page_chunks_overlay.insert(
                        *dense_slot,
                        PageChunkRange {
                            first_chunk_id: first.chunk_id as u32,
                            chunk_count: chunks.len() as u16,
                            flags: 0,
                        },
                    );
                } else {
                    d.page_chunks_overlay.insert(
                        *dense_slot,
                        PageChunkRange {
                            first_chunk_id: 0,
                            chunk_count: 0,
                            flags: 0,
                        },
                    );
                }
            }
            WalOp::DeletePage { dense_slot, .. } | WalOp::PurgePage { dense_slot, .. } => {
                d.added_live.remove(*dense_slot);
                d.removed_live.insert(*dense_slot);
                d.added_public.remove(*dense_slot);
                d.removed_public.insert(*dense_slot);
                if let Some(old_tid) = d.slot_type_override.remove(dense_slot) {
                    d.by_type_rem.entry(old_tid).or_default().insert(*dense_slot);
                }
                for bm in d.by_type_add.values_mut() {
                    bm.remove(*dense_slot);
                }
                if let Some(old_sid) = d.slot_source_override.remove(dense_slot) {
                    d.by_source_rem
                        .entry(old_sid)
                        .or_default()
                        .insert(*dense_slot);
                }
                for bm in d.by_source_add.values_mut() {
                    bm.remove(*dense_slot);
                }
                if let Some(old_acl) = d.slot_acl_override.remove(dense_slot) {
                    d.by_acl_rem.entry(old_acl).or_default().insert(*dense_slot);
                }
                for bm in d.by_acl_add.values_mut() {
                    bm.remove(*dense_slot);
                }
                d.page_chunks_overlay.remove(dense_slot);
            }
            WalOp::UpdatePolicy {
                acl_ref,
                is_public_world,
                affected_slots,
                ..
            } => {
                // Keep policy-level visibility aligned with WAL and Policy5AclCache:
                // per-slot UpdatePolicy(acl_ref=0, is_public_world=true, affected_slots=[..])
                // never lifts a blanket acl_ref=0 demotion.
                let is_policy_level =
                    *acl_ref != 0 || !*is_public_world || affected_slots.is_empty();
                let mut policy_state_mutated = false;
                if is_policy_level {
                    d.acl_policy_public.insert(*acl_ref, *is_public_world);
                    policy_state_mutated = true;
                }
                let effective_public = *is_public_world
                    && d.acl_policy_public.get(acl_ref).copied().unwrap_or(true);
                // For acl_ref==0 with is_public_world==true, NEVER sweep all existing by_acl(0) slots
                // because private acl_ref==0 pages (is_public_world==false) share acl_ref==0!
                // Only target explicitly named affected_slots.
                let mut target_slots = if *acl_ref == 0 && *is_public_world {
                    RoaringBitmap::new()
                } else {
                    let mut bm = disk_acl_bm
                        .as_ref()
                        .map(|a| (**a).clone())
                        .unwrap_or_default();
                    if let Some(add) = d.by_acl_add.get(acl_ref) {
                        bm |= add;
                    }
                    if let Some(rem) = d.by_acl_rem.get(acl_ref) {
                        bm -= rem;
                    }
                    for (&slot, &cur_acl) in &d.slot_acl_override {
                        if cur_acl != *acl_ref {
                            bm.remove(slot);
                        }
                    }
                    bm
                };
                let mut acl_override_mutated = false;
                for &slot in affected_slots {
                    acl_override_mutated = true;
                    if let Some(old_acl) = d.slot_acl_override.insert(slot, *acl_ref)
                        && old_acl != *acl_ref
                    {
                        if let Some(a) = d.by_acl_add.get_mut(&old_acl) {
                            a.remove(slot);
                        }
                        d.by_acl_rem.entry(old_acl).or_default().insert(slot);
                    }
                    if let Some(r) = d.by_acl_rem.get_mut(acl_ref) {
                        r.remove(slot);
                    }
                    d.by_acl_add.entry(*acl_ref).or_default().insert(slot);
                    target_slots.insert(slot);
                }
                if effective_public && !target_slots.is_empty() {
                    let mut live_now = disk_live_bm
                        .as_ref()
                        .map(|a| (**a).clone())
                        .unwrap_or_default();
                    if let Some(q) = disk_quar_bm.as_ref() {
                        live_now -= q.as_ref();
                    }
                    live_now |= &d.added_live;
                    live_now -= &d.removed_live;
                    target_slots &= &live_now;
                }
                if target_slots.is_empty() {
                    mutated = acl_override_mutated || policy_state_mutated;
                } else if effective_public {
                    d.removed_public -= &target_slots;
                    d.added_public |= &target_slots;
                } else {
                    d.added_public -= &target_slots;
                    d.removed_public |= &target_slots;
                }
            }
            _ => {
                mutated = false;
            }
        }
        if mutated {
            self.dirty_gen.fetch_add(1, Ordering::AcqRel);
            self.deltas_dirty.store(true, Ordering::Release);
        }
        Ok(())
    }

    pub fn public_delta_bitmaps(&self) -> (RoaringBitmap, RoaringBitmap) {
        let d = self.deltas.read().unwrap();
        (d.added_public.clone(), d.removed_public.clone())
    }

    pub fn public_pages(&self) -> io::Result<RoaringBitmap> {
        Ok((*self.public_pages_arc()?).clone())
    }

    pub fn public_pages_arc(&self) -> io::Result<Arc<RoaringBitmap>> {
        let gen0 = self.dirty_gen.load(Ordering::Acquire);
        if let Some((cached_gen, ref arc)) = *self.public_pages_cache.read().unwrap()
            && cached_gen == gen0
        {
            return Ok(Arc::clone(arc));
        }
        let disk = self.load_disk_bitmap(KIND_PUBLIC_PAGES, 0)?;
        let (gen1, arc) = loop {
            let pre_gen = self.dirty_gen.load(Ordering::Acquire);
            let demoted_acls: Vec<u32> = self
                .deltas
                .read()
                .unwrap()
                .acl_policy_public
                .iter()
                .filter_map(|(&acl_ref, &is_pub)| (!is_pub).then_some(acl_ref))
                .collect();
            let mut demoted_disk_bms: Vec<(u32, Arc<RoaringBitmap>)> =
                Vec::with_capacity(demoted_acls.len());
            for acl_ref in demoted_acls {
                demoted_disk_bms.push((acl_ref, self.load_disk_bitmap(KIND_BY_ACL, acl_ref)?));
            }
            let d = self.deltas.read().unwrap();
            let g = self.dirty_gen.load(Ordering::Acquire);
            if g != pre_gen {
                continue;
            }
            let mut bm = (*disk).clone();
            bm |= &d.added_public;
            bm -= &d.removed_public;
            for (acl_ref, disk_acl) in &demoted_disk_bms {
                if d.acl_policy_public.get(acl_ref) == Some(&false) {
                    let mut acl_slots = (**disk_acl).clone();
                    if let Some(add) = d.by_acl_add.get(acl_ref) {
                        acl_slots |= add;
                    }
                    if let Some(rem) = d.by_acl_rem.get(acl_ref) {
                        acl_slots -= rem;
                    }
                    for (&slot, &cur_acl) in &d.slot_acl_override {
                        if cur_acl != *acl_ref {
                            acl_slots.remove(slot);
                        }
                    }
                    bm -= &acl_slots;
                }
            }
            break (g, Arc::new(bm));
        };
        if self.dirty_gen.load(Ordering::Acquire) == gen1 {
            let mut w = self.public_pages_cache.write().unwrap();
            if w.as_ref().is_none_or(|(g, _)| *g <= gen1) {
                *w = Some((gen1, Arc::clone(&arc)));
            }
        }
        Ok(arc)
    }

    /// Computes live public pages clamped fail-closed against `snap.wal_tail_mask`
    /// (`acl_policy_overrides`, `policy_overrides`, and `deleted_or_purged_slots`).
    pub fn public_pages_for_snapshot(&self, snap: &ConsistentSnapshot) -> io::Result<RoaringBitmap> {
        let live = self.live_pages(snap)?;
        let mut bm = (*self.public_pages_arc()?).clone();
        let persisted_acl_public = self.deltas.read().unwrap().acl_policy_public.clone();
        for (&acl_ref, ov) in &snap.wal_tail_mask.acl_policy_overrides {
            if !ov.is_public_world {
                bm -= self.by_acl(acl_ref)?;
            } else if acl_ref != 0 {
                bm |= self.by_acl(acl_ref)? & &live;
            }
        }
        for (&slot, ov) in &snap.wal_tail_mask.policy_overrides {
            let (eff_acl, tail_pub) = snap
                .wal_tail_mask
                .resolve_policy_override(slot, ov.acl_ref)
                .map(|(a, p, _)| (a, p))
                .unwrap_or((ov.acl_ref, ov.is_public_world));
            let persisted_pub = if snap.wal_tail_mask.acl_policy_overrides.contains_key(&eff_acl) {
                true
            } else {
                persisted_acl_public.get(&eff_acl).copied().unwrap_or(true)
            };
            if tail_pub && persisted_pub && live.contains(slot) {
                bm.insert(slot);
            } else {
                bm.remove(slot);
            }
        }
        bm &= &live;
        Ok(bm)
    }

    pub fn live_pages(&self, snap: &ConsistentSnapshot) -> io::Result<RoaringBitmap> {
        let mut bm = (*self.load_disk_bitmap(KIND_LIVE_PAGES, 0)?).clone();
        let q = self.load_disk_bitmap(KIND_QUARANTINED_PAGES, 0)?;
        bm -= q.as_ref();
        let d = self.deltas.read().unwrap();
        bm |= &d.added_live;
        bm -= &d.removed_live;
        for &slot in &snap.wal_tail_mask.deleted_or_purged_slots {
            bm.remove(slot);
        }
        Ok(bm)
    }

    pub fn by_type(&self, type_id: u32) -> io::Result<RoaringBitmap> {
        let mut bm = (*self.load_disk_bitmap(KIND_BY_TYPE, type_id)?).clone();
        let d = self.deltas.read().unwrap();
        if let Some(add) = d.by_type_add.get(&type_id) {
            bm |= add;
        }
        if let Some(rem) = d.by_type_rem.get(&type_id) {
            bm -= rem;
        }
        bm -= &d.removed_live;
        for (&slot, &cur_tid) in &d.slot_type_override {
            if cur_tid != type_id {
                bm.remove(slot);
            }
        }
        Ok(bm)
    }

    pub fn by_source(&self, source_id: u32) -> io::Result<RoaringBitmap> {
        let mut bm = (*self.load_disk_bitmap(KIND_BY_SOURCE, source_id)?).clone();
        let d = self.deltas.read().unwrap();
        if let Some(add) = d.by_source_add.get(&source_id) {
            bm |= add;
        }
        if let Some(rem) = d.by_source_rem.get(&source_id) {
            bm -= rem;
        }
        bm -= &d.removed_live;
        for (&slot, &cur_sid) in &d.slot_source_override {
            if cur_sid != source_id {
                bm.remove(slot);
            }
        }
        Ok(bm)
    }

    pub fn by_tag(&self, tag_id: u32) -> io::Result<RoaringBitmap> {
        Ok((*self.load_disk_bitmap(KIND_BY_TAG, tag_id)?).clone())
    }

    pub fn by_acl(&self, acl_ref: u32) -> io::Result<RoaringBitmap> {
        let mut bm = (*self.load_disk_bitmap(KIND_BY_ACL, acl_ref)?).clone();
        let d = self.deltas.read().unwrap();
        if let Some(add) = d.by_acl_add.get(&acl_ref) {
            bm |= add;
        }
        if let Some(rem) = d.by_acl_rem.get(&acl_ref) {
            bm -= rem;
        }
        for (&slot, &cur_acl) in &d.slot_acl_override {
            if cur_acl != acl_ref {
                bm.remove(slot);
            }
        }
        Ok(bm)
    }

    pub fn emb_state_chunks(&self, state: u8) -> io::Result<Arc<RoaringBitmap>> {
        self.load_disk_bitmap(KIND_EMB_STATE, u32::from(state))
    }

    pub fn page_chunk_range(&self, dense_slot: u32) -> io::Result<Option<PageChunkRange>> {
        if let Some(&r) = self.deltas.read().unwrap().page_chunks_overlay.get(&dense_slot) {
            return Ok(Some(r));
        }
        let fguard = self.page_chunks_file.read().unwrap();
        let Some(f) = fguard.as_ref() else {
            return Ok(None);
        };
        let off = u64::from(dense_slot) * PageChunkRange::ENCODED_BYTES as u64;
        let flen = f.metadata()?.len();
        if off >= flen {
            return Ok(None);
        }
        if off
            .checked_add(PageChunkRange::ENCODED_BYTES as u64)
            .is_none_or(|end| end > flen)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("truncated page_chunks.bin record at slot {dense_slot}"),
            ));
        }
        let mut buf = [0_u8; PageChunkRange::ENCODED_BYTES];
        f.read_exact_at(&mut buf, off)?;
        Ok(Some(PageChunkRange::decode(&buf)))
    }

    pub fn expand_pages_to_chunks(&self, pages: &RoaringBitmap) -> io::Result<RoaringBitmap> {
        let mut chunks = RoaringBitmap::new();
        let fguard = self.page_chunks_file.read().unwrap();
        let deltas = self.deltas.read().unwrap();
        if let Some(f) = fguard.as_ref() {
            let file_len = f.metadata()?.len();
            let max_slots = (file_len / 8) as u32;
            let mut buf = [0_u8; 8];
            for slot in pages.iter() {
                let r = if let Some(&ov) = deltas.page_chunks_overlay.get(&slot) {
                    ov
                } else if slot < max_slots {
                    f.read_exact_at(&mut buf, u64::from(slot) * 8)?;
                    PageChunkRange::decode(&buf)
                } else {
                    continue;
                };
                if r.chunk_count > 0 {
                    let end = r
                        .first_chunk_id
                        .checked_add(u32::from(r.chunk_count))
                        .ok_or_else(|| {
                            io::Error::new(
                                io::ErrorKind::InvalidData,
                                format!("page_chunks chunk range overflow for slot {slot}"),
                            )
                        })?;
                    chunks.insert_range(r.first_chunk_id..end);
                }
            }
        } else {
            for slot in pages.iter() {
                if let Some(&r) = deltas.page_chunks_overlay.get(&slot)
                    && r.chunk_count > 0
                {
                    let end = r
                        .first_chunk_id
                        .checked_add(u32::from(r.chunk_count))
                        .ok_or_else(|| {
                            io::Error::new(
                                io::ErrorKind::InvalidData,
                                format!("page_chunks overlay range overflow for slot {slot}"),
                            )
                        })?;
                    chunks.insert_range(r.first_chunk_id..end);
                }
            }
        }
        Ok(chunks)
    }

    fn write_bm(buf: &mut Vec<u8>, bm: &RoaringBitmap) -> io::Result<()> {
        let sz = bm.serialized_size();
        buf.extend_from_slice(&(sz as u32).to_le_bytes());
        bm.serialize_into(buf)?;
        Ok(())
    }

    fn write_bm_map(buf: &mut Vec<u8>, map: &HashMap<u32, RoaringBitmap>) -> io::Result<()> {
        let mut entries: Vec<(u32, &RoaringBitmap)> = map
            .iter()
            .filter(|(_, bm)| !bm.is_empty())
            .map(|(&k, bm)| (k, bm))
            .collect();
        entries.sort_unstable_by_key(|(k, _)| *k);
        buf.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        for (k, bm) in entries {
            buf.extend_from_slice(&k.to_le_bytes());
            Self::write_bm(buf, bm)?;
        }
        Ok(())
    }

    fn read_bm(raw: &[u8], pos: &mut usize) -> io::Result<RoaringBitmap> {
        if *pos + 4 > raw.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated roaring bitmap len"));
        }
        let sz = u32::from_le_bytes(raw[*pos..*pos + 4].try_into().unwrap()) as usize;
        *pos += 4;
        if *pos + sz > raw.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated roaring bitmap body"));
        }
        let bm = RoaringBitmap::deserialize_from(Cursor::new(&raw[*pos..*pos + sz]))?;
        *pos += sz;
        Ok(bm)
    }

    fn read_bm_map(raw: &[u8], pos: &mut usize) -> io::Result<HashMap<u32, RoaringBitmap>> {
        if *pos + 4 > raw.len() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated roaring map len"));
        }
        let count = u32::from_le_bytes(raw[*pos..*pos + 4].try_into().unwrap()) as usize;
        *pos += 4;
        let max_entries = (raw.len() - *pos) / 8;
        if count > max_entries {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt roaring map count {count} exceeds remaining buffer capacity {max_entries}"),
            ));
        }
        let mut map = HashMap::with_capacity(count.min(65_536));
        for _ in 0..count {
            if *pos + 4 > raw.len() {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated roaring map key"));
            }
            let k = u32::from_le_bytes(raw[*pos..*pos + 4].try_into().unwrap());
            *pos += 4;
            let bm = Self::read_bm(raw, pos)?;
            map.insert(k, bm);
        }
        Ok(map)
    }

    fn load_deltas_file(path: &Path) -> io::Result<LiveDeltaBitmaps> {
        let mut d = LiveDeltaBitmaps::default();
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(d);
        };
        if raw.len() < 8 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "corrupt roaring_deltas.bin header/magic",
            ));
        }
        let version: u8 = match &raw[0..8] {
            m if m == ROARING_DELTAS_MAGIC_V1 => 1,
            m if m == ROARING_DELTAS_MAGIC_V2 => 2,
            m if m == ROARING_DELTAS_MAGIC_V3 => 3,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt roaring_deltas.bin header/magic",
                ));
            }
        };
        let mut pos = 8_usize;
        d.added_live = Self::read_bm(&raw, &mut pos)?;
        d.removed_live = Self::read_bm(&raw, &mut pos)?;
        d.added_public = Self::read_bm(&raw, &mut pos)?;
        d.removed_public = Self::read_bm(&raw, &mut pos)?;
        d.by_type_add = Self::read_bm_map(&raw, &mut pos)?;
        d.by_source_add = Self::read_bm_map(&raw, &mut pos)?;
        d.by_acl_add = Self::read_bm_map(&raw, &mut pos)?;
        d.by_acl_rem = Self::read_bm_map(&raw, &mut pos)?;
        if version >= 2 || pos < raw.len() {
            if pos + 4 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin slot_acl_override count",
                ));
            }
            let n_ov = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let need = n_ov.checked_mul(8).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "roaring_deltas.bin slot_acl_override overflow")
            })?;
            if pos.checked_add(need).is_none_or(|end| end > raw.len()) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin slot_acl_override entries",
                ));
            }
            for _ in 0..n_ov {
                let slot = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
                let acl_ref = u32::from_le_bytes(raw[pos + 4..pos + 8].try_into().unwrap());
                pos += 8;
                d.slot_acl_override.insert(slot, acl_ref);
            }
        }
        if version >= 2 || pos < raw.len() {
            if pos + 4 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin page_chunks_overlay count",
                ));
            }
            let n_pc = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let need = n_pc.checked_mul(12).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "roaring_deltas.bin page_chunks_overlay overflow")
            })?;
            if pos.checked_add(need).is_none_or(|end| end > raw.len()) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin page_chunks_overlay entries",
                ));
            }
            for _ in 0..n_pc {
                let slot = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
                let range = PageChunkRange::decode(raw[pos + 4..pos + 12].try_into().unwrap());
                pos += 12;
                d.page_chunks_overlay.insert(slot, range);
            }
        }
        if version >= 2 {
            d.by_type_rem = Self::read_bm_map(&raw, &mut pos)?;
            d.by_source_rem = Self::read_bm_map(&raw, &mut pos)?;
            for target in [&mut d.slot_type_override, &mut d.slot_source_override] {
                if pos + 4 > raw.len() {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "truncated roaring_deltas.bin v2 override count",
                    ));
                }
                let n = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                let need = n.checked_mul(8).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "roaring_deltas.bin v2 override overflow")
                })?;
                if pos.checked_add(need).is_none_or(|end| end > raw.len()) {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "truncated roaring_deltas.bin v2 override entries",
                    ));
                }
                for _ in 0..n {
                    let slot = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
                    let val = u32::from_le_bytes(raw[pos + 4..pos + 8].try_into().unwrap());
                    pos += 8;
                    target.insert(slot, val);
                }
            }
        }
        if version >= 3 {
            if pos + 4 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin v3 acl_policy_public count",
                ));
            }
            let n = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            let need = n.checked_mul(5).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "roaring_deltas.bin v3 acl_policy_public overflow")
            })?;
            if pos.checked_add(need).is_none_or(|end| end > raw.len()) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated roaring_deltas.bin v3 acl_policy_public entries",
                ));
            }
            for _ in 0..n {
                let acl_ref = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
                let is_pub = match raw[pos + 4] {
                    0 => false,
                    1 => true,
                    other => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("corrupt roaring_deltas.bin acl_policy_public flag: {other}"),
                        ));
                    }
                };
                pos += 5;
                d.acl_policy_public.insert(acl_ref, is_pub);
            }
        }
        if pos != raw.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "trailing garbage in roaring_deltas.bin",
            ));
        }
        Ok(d)
    }

    pub fn is_deltas_dirty(&self) -> bool {
        self.deltas_dirty.load(Ordering::Acquire)
            || self.dirty_gen.load(Ordering::Acquire) != self.persisted_gen.load(Ordering::Acquire)
    }

    pub fn persist_acl_and_live_updates(&self) -> io::Result<()> {
        let _pl = self.persist_lock.lock().unwrap();
        if !self.is_deltas_dirty() {
            return Ok(());
        }
        let (snap_gen, buf) = {
            let d = self.deltas.read().unwrap();
            let cur_gen = self.dirty_gen.load(Ordering::Acquire);
            let mut out = Vec::with_capacity(512);
            out.extend_from_slice(ROARING_DELTAS_MAGIC_V3);
            Self::write_bm(&mut out, &d.added_live)?;
            Self::write_bm(&mut out, &d.removed_live)?;
            Self::write_bm(&mut out, &d.added_public)?;
            Self::write_bm(&mut out, &d.removed_public)?;
            Self::write_bm_map(&mut out, &d.by_type_add)?;
            Self::write_bm_map(&mut out, &d.by_source_add)?;
            Self::write_bm_map(&mut out, &d.by_acl_add)?;
            Self::write_bm_map(&mut out, &d.by_acl_rem)?;

            let mut ovs: Vec<(u32, u32)> = d.slot_acl_override.iter().map(|(&k, &v)| (k, v)).collect();
            ovs.sort_unstable_by_key(|(k, _)| *k);
            out.extend_from_slice(&(ovs.len() as u32).to_le_bytes());
            for (slot, acl_ref) in ovs {
                out.extend_from_slice(&slot.to_le_bytes());
                out.extend_from_slice(&acl_ref.to_le_bytes());
            }

            let mut pcs: Vec<(u32, PageChunkRange)> =
                d.page_chunks_overlay.iter().map(|(&k, &v)| (k, v)).collect();
            pcs.sort_unstable_by_key(|(k, _)| *k);
            out.extend_from_slice(&(pcs.len() as u32).to_le_bytes());
            for (slot, range) in pcs {
                out.extend_from_slice(&slot.to_le_bytes());
                out.extend_from_slice(&range.encode());
            }
            Self::write_bm_map(&mut out, &d.by_type_rem)?;
            Self::write_bm_map(&mut out, &d.by_source_rem)?;
            for map in [&d.slot_type_override, &d.slot_source_override] {
                let mut pairs: Vec<(u32, u32)> = map.iter().map(|(&k, &v)| (k, v)).collect();
                pairs.sort_unstable_by_key(|(k, _)| *k);
                out.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
                for (slot, val) in pairs {
                    out.extend_from_slice(&slot.to_le_bytes());
                    out.extend_from_slice(&val.to_le_bytes());
                }
            }
            let mut acl_pols: Vec<(u32, bool)> =
                d.acl_policy_public.iter().map(|(&k, &v)| (k, v)).collect();
            acl_pols.sort_unstable_by_key(|(k, _)| *k);
            out.extend_from_slice(&(acl_pols.len() as u32).to_le_bytes());
            for (acl_ref, is_pub) in acl_pols {
                out.extend_from_slice(&acl_ref.to_le_bytes());
                out.push(u8::from(is_pub));
            }
            (cur_gen, out)
        };
        write_atomic_file_synced(&self.root, &self.deltas_filename, &buf)?;
        self.persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
        {
            let _d = self.deltas.read().unwrap();
            if self.dirty_gen.load(Ordering::Acquire) == snap_gen {
                self.deltas_dirty.store(false, Ordering::Release);
            }
        }
        Ok(())
    }
}

/// Policy-5 ACL rule for one `acl_ref`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AclPolicyRule {
    pub acl_ref: u32,
    pub is_public_world: bool,
    pub allowed_principals: BTreeSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AclStateDisk {
    version: u32,
    policy_epoch: u64,
    caller_grant_epoch: u64,
    policies: BTreeMap<u32, AclPolicyRule>,
    caller_grants: BTreeMap<String, BTreeSet<u32>>,
    #[serde(default)]
    revoked_principals: BTreeSet<String>,
    #[serde(default)]
    revoked_policy_denials: BTreeSet<(String, u32)>,
}

type AclCacheKey = (String, u64, u64, u64, u64, u64);

#[derive(Debug, Default)]
struct AclState {
    policies: BTreeMap<u32, AclPolicyRule>,
    caller_grants: BTreeMap<String, BTreeSet<u32>>,
    revoked_principals: BTreeSet<String>,
    revoked_policy_denials: BTreeSet<(String, u32)>,
    cache: HashMap<AclCacheKey, Arc<RoaringBitmap>>,
}

/// Policy-5 ACL cache strictly keyed by
/// `(caller_id, policy_epoch, caller_grant_epoch, slot_epoch, roaring_instance_id, roaring_dirty_gen)`
/// with atomic on-disk persistence (`acl_state.bin`) and `ConsistentSnapshot.wal_tail_mask`
/// enforcement BEFORE scoring/ranking.
pub struct Policy5AclCache {
    root: Option<PathBuf>,
    state: RwLock<AclState>,
    policy_epoch: AtomicU64,
    caller_grant_epoch: AtomicU64,
    persisted_policy_epoch: AtomicU64,
    persisted_caller_grant_epoch: AtomicU64,
    slot_epoch: AtomicU64,
    dirty: AtomicBool,
    dirty_gen: AtomicU64,
    persisted_gen: AtomicU64,
    persist_lock: Mutex<()>,
    bug_ignore_caller_grant_epoch: AtomicBool,
    cache_hits: AtomicU64,
    cache_misses: AtomicU64,
}

impl Default for Policy5AclCache {
    fn default() -> Self {
        Self::new()
    }
}

impl Policy5AclCache {
    pub fn new() -> Self {
        let mut policies = BTreeMap::new();
        policies.insert(
            0,
            AclPolicyRule {
                acl_ref: 0,
                is_public_world: true,
                allowed_principals: BTreeSet::new(),
            },
        );
        Self {
            root: None,
            state: RwLock::new(AclState {
                policies,
                caller_grants: BTreeMap::new(),
                revoked_principals: BTreeSet::new(),
                revoked_policy_denials: BTreeSet::new(),
                cache: HashMap::new(),
            }),
            policy_epoch: AtomicU64::new(0),
            caller_grant_epoch: AtomicU64::new(0),
            persisted_policy_epoch: AtomicU64::new(0),
            persisted_caller_grant_epoch: AtomicU64::new(0),
            slot_epoch: AtomicU64::new(0),
            dirty: AtomicBool::new(false),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
            persist_lock: Mutex::new(()),
            bug_ignore_caller_grant_epoch: AtomicBool::new(false),
            cache_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
        }
    }

    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let path = root.join("acl_state.bin");
        let (
            mut policies,
            mut caller_grants,
            revoked_principals,
            mut revoked_policy_denials,
            policy_epoch,
            caller_grant_epoch,
        ) = if let Some(raw) = read_regular_optional_file(&path)? {
            let disk: AclStateDisk = serde_json::from_slice(&raw)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            if disk.version != 1 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsupported acl_state.bin version {}", disk.version),
                ));
            }
            (
                disk.policies,
                disk.caller_grants,
                disk.revoked_principals,
                disk.revoked_policy_denials,
                disk.policy_epoch,
                disk.caller_grant_epoch,
            )
        } else {
            (
                BTreeMap::new(),
                BTreeMap::new(),
                BTreeSet::new(),
                BTreeSet::new(),
                0,
                0,
            )
        };
        if !revoked_principals.is_empty() {
            caller_grants.retain(|p, _| !Self::is_revoked_in_set(&revoked_principals, p));
            for (&rule_ref, rule) in policies.iter_mut() {
                let mut scrubbed: Vec<String> = Vec::new();
                rule.allowed_principals.retain(|p| {
                    if Self::is_revoked_in_set(&revoked_principals, p) {
                        scrubbed.push(Self::principal_aliases(p).0.to_string());
                        false
                    } else {
                        true
                    }
                });
                for bare in scrubbed {
                    revoked_policy_denials.insert((bare, rule_ref));
                }
            }
        }
        policies.entry(0).or_insert_with(|| AclPolicyRule {
            acl_ref: 0,
            is_public_world: true,
            allowed_principals: BTreeSet::new(),
        });
        Ok(Self {
            root: Some(root),
            state: RwLock::new(AclState {
                policies,
                caller_grants,
                revoked_principals,
                revoked_policy_denials,
                cache: HashMap::new(),
            }),
            policy_epoch: AtomicU64::new(policy_epoch),
            caller_grant_epoch: AtomicU64::new(caller_grant_epoch),
            persisted_policy_epoch: AtomicU64::new(policy_epoch),
            persisted_caller_grant_epoch: AtomicU64::new(caller_grant_epoch),
            slot_epoch: AtomicU64::new(0),
            dirty: AtomicBool::new(false),
            dirty_gen: AtomicU64::new(0),
            persisted_gen: AtomicU64::new(0),
            persist_lock: Mutex::new(()),
            bug_ignore_caller_grant_epoch: AtomicBool::new(false),
            cache_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
        })
    }

    pub fn epochs(&self) -> (u64, u64) {
        (
            self.policy_epoch.load(Ordering::Acquire),
            self.caller_grant_epoch.load(Ordering::Acquire),
        )
    }

    pub fn persist(&self, policy_epoch: u64, caller_grant_epoch: u64) -> io::Result<()> {
        let Some(ref root) = self.root else {
            return Ok(());
        };
        let _pl = self.persist_lock.lock().unwrap();
        let pe = self.policy_epoch.fetch_max(policy_epoch, Ordering::AcqRel).max(policy_epoch);
        let ge = self
            .caller_grant_epoch
            .fetch_max(caller_grant_epoch, Ordering::AcqRel)
            .max(caller_grant_epoch);
        let dst = root.join("acl_state.bin");
        let (snap_gen, payload) = {
            let st = self.state.read().unwrap();
            let cur_gen = self.dirty_gen.load(Ordering::Acquire);
            let epochs_advanced = pe > self.persisted_policy_epoch.load(Ordering::Acquire)
                || ge > self.persisted_caller_grant_epoch.load(Ordering::Acquire);
            let is_dirty = self.dirty.load(Ordering::Acquire)
                || cur_gen != self.persisted_gen.load(Ordering::Acquire)
                || epochs_advanced;
            let has_non_default = st.policies.len() > 1
                || !st.caller_grants.is_empty()
                || !st.revoked_principals.is_empty()
                || !st.revoked_policy_denials.is_empty()
                || pe > 0
                || ge > 0;
            if !is_dirty && (!has_non_default || path_exists_no_symlink(&dst)?) {
                return Ok(());
            }
            let disk = AclStateDisk {
                version: 1,
                policy_epoch: pe,
                caller_grant_epoch: ge,
                policies: st.policies.clone(),
                caller_grants: st.caller_grants.clone(),
                revoked_principals: st.revoked_principals.clone(),
                revoked_policy_denials: st.revoked_policy_denials.clone(),
            };
            let bytes = serde_json::to_vec(&disk).map_err(|e| io::Error::other(e.to_string()))?;
            (cur_gen, bytes)
        };
        write_atomic_file_synced(root, "acl_state.bin", &payload)?;
        self.persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
        self.persisted_policy_epoch.fetch_max(pe, Ordering::AcqRel);
        self.persisted_caller_grant_epoch.fetch_max(ge, Ordering::AcqRel);
        {
            let _st = self.state.read().unwrap();
            if self.dirty_gen.load(Ordering::Acquire) == snap_gen {
                self.dirty.store(false, Ordering::Release);
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn set_bug_ignore_caller_grant_epoch(&self, v: bool) {
        self.bug_ignore_caller_grant_epoch.store(v, Ordering::SeqCst);
        self.state.write().unwrap().cache.clear();
    }

    pub fn invalidate_cache(&self) {
        let mut st = self.state.write().unwrap();
        self.slot_epoch.fetch_add(1, Ordering::AcqRel);
        st.cache.clear();
    }

    pub fn policy_is_public(&self, acl_ref: u32) -> Option<bool> {
        self.state
            .read()
            .unwrap()
            .policies
            .get(&acl_ref)
            .map(|r| r.is_public_world)
    }

    fn is_revoked_in_set(revoked: &BTreeSet<String>, principal: &str) -> bool {
        let (bare, with_prefix) = Self::principal_aliases(principal);
        revoked.contains(principal) || revoked.contains(bare) || revoked.contains(&with_prefix)
    }

    pub fn upsert_policy(&self, mut rule: AclPolicyRule) {
        let mut st = self.state.write().unwrap();
        let acl_ref = rule.acl_ref;
        // Clear prior revocation-scrub denials for this acl_ref only for principals that are
        // no longer globally revoked, then scrub any currently revoked principals so dormant
        // UpdatePolicy grants never accumulate while globally revoked.
        let revoked_snapshot = st.revoked_principals.clone();
        st.revoked_policy_denials
            .retain(|(p, r)| *r != acl_ref || Self::is_revoked_in_set(&revoked_snapshot, p));
        let mut newly_scrubbed: Vec<String> = Vec::new();
        rule.allowed_principals.retain(|p| {
            if Self::is_revoked_in_set(&revoked_snapshot, p) {
                newly_scrubbed.push(Self::principal_aliases(p).0.to_string());
                false
            } else {
                true
            }
        });
        for bare in newly_scrubbed {
            st.revoked_policy_denials.insert((bare, acl_ref));
        }
        st.policies.insert(acl_ref, rule);
        st.cache.clear();
        self.slot_epoch.fetch_add(1, Ordering::AcqRel);
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
    }

    pub fn grant_principal(&self, principal_id: &str, acl_ref: u32) {
        let (bare, with_prefix) = Self::principal_aliases(principal_id);
        let mut st = self.state.write().unwrap();
        let was_globally_revoked = Self::is_revoked_in_set(&st.revoked_principals, principal_id);
        if was_globally_revoked {
            // Scrub any dormant grants (from UpdatePolicy or persisted state) before lifting
            // global revocation so a single-rule grant NEVER resurrects stale access!
            st.caller_grants.remove(principal_id);
            st.caller_grants.remove(bare);
            st.caller_grants.remove(&with_prefix);
            let mut scrubbed_refs: Vec<u32> = Vec::new();
            for (&rule_ref, rule) in st.policies.iter_mut() {
                let removed = rule.allowed_principals.remove(principal_id)
                    | rule.allowed_principals.remove(bare)
                    | rule.allowed_principals.remove(&with_prefix);
                if removed && rule_ref != acl_ref {
                    scrubbed_refs.push(rule_ref);
                }
            }
            for rule_ref in scrubbed_refs {
                st.revoked_policy_denials
                    .insert((bare.to_string(), rule_ref));
            }
        }
        st.revoked_principals.remove(principal_id);
        st.revoked_principals.remove(bare);
        st.revoked_principals.remove(&with_prefix);
        st.revoked_policy_denials.remove(&(bare.to_string(), acl_ref));
        st.caller_grants
            .entry(principal_id.to_string())
            .or_default()
            .insert(acl_ref);
        st.cache.clear();
        self.slot_epoch.fetch_add(1, Ordering::AcqRel);
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
    }

    fn principal_aliases(principal: &str) -> (&str, String) {
        let bare = principal.strip_prefix("member:").unwrap_or(principal);
        (bare, format!("member:{bare}"))
    }

    fn principal_has_grant_for_rule(
        st: &AclState,
        principal: &str,
        bare: &str,
        with_prefix: &str,
        acl_ref: u32,
        rule: &AclPolicyRule,
    ) -> bool {
        let has_policy = rule.allowed_principals.contains(principal)
            || rule.allowed_principals.contains(bare)
            || rule.allowed_principals.contains(with_prefix);
        if has_policy {
            return true;
        }
        st.caller_grants
            .get(principal)
            .is_some_and(|g| g.contains(&acl_ref))
            || st
                .caller_grants
                .get(bare)
                .is_some_and(|g| g.contains(&acl_ref))
            || st
                .caller_grants
                .get(with_prefix)
                .is_some_and(|g| g.contains(&acl_ref))
    }

    pub fn revoke_principal(&self, principal_id: &str, acl_ref: Option<u32>) {
        let (bare, with_prefix) = Self::principal_aliases(principal_id);
        let mut st = self.state.write().unwrap();
        match acl_ref {
            None => {
                st.revoked_principals.insert(bare.to_string());
                st.revoked_principals.insert(with_prefix.clone());
                st.caller_grants.remove(principal_id);
                st.caller_grants.remove(bare);
                st.caller_grants.remove(&with_prefix);
                let mut scrubbed_refs: Vec<u32> = Vec::new();
                for (&rule_ref, rule) in st.policies.iter_mut() {
                    let removed = rule.allowed_principals.remove(principal_id)
                        | rule.allowed_principals.remove(bare)
                        | rule.allowed_principals.remove(&with_prefix);
                    if removed {
                        scrubbed_refs.push(rule_ref);
                    }
                }
                for rule_ref in scrubbed_refs {
                    st.revoked_policy_denials
                        .insert((bare.to_string(), rule_ref));
                }
            }
            Some(r) => {
                let mut removed_from_policy = false;
                for alias in [principal_id, bare, with_prefix.as_str()] {
                    if let Some(s) = st.caller_grants.get_mut(alias) {
                        s.remove(&r);
                    }
                    if let Some(rule) = st.policies.get_mut(&r)
                        && rule.allowed_principals.remove(alias)
                    {
                        removed_from_policy = true;
                    }
                }
                if removed_from_policy {
                    st.revoked_policy_denials.insert((bare.to_string(), r));
                }
            }
        }
        if !self.bug_ignore_caller_grant_epoch.load(Ordering::SeqCst) {
            st.cache.retain(|(p, _, _, _, _, _), _| {
                p != principal_id && p != bare && p != &with_prefix
            });
            self.slot_epoch.fetch_add(1, Ordering::AcqRel);
        }
        self.dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
    }

    pub fn apply_wal_op(&self, op: &WalOp) {
        match op {
            WalOp::UpdatePolicy {
                acl_ref,
                policy_json,
                is_public_world,
                affected_slots,
                new_policy_epoch,
                ..
            } => {
                // Keep Policy5AclCache aligned with WAL policy semantics: a per-slot
                // UpdatePolicy(acl_ref=0, is_public_world=true, affected_slots=[..])
                // never overrides a blanket acl_ref=0 demotion (only affected_slots=[] does).
                let is_policy_level =
                    *acl_ref != 0 || !*is_public_world || affected_slots.is_empty();
                if is_policy_level {
                    let allowed_principals = serde_json::from_str::<AclPolicyRule>(policy_json)
                        .map(|r| r.allowed_principals)
                        .unwrap_or_default();
                    self.upsert_policy(AclPolicyRule {
                        acl_ref: *acl_ref,
                        is_public_world: *is_public_world,
                        allowed_principals,
                    });
                } else {
                    self.invalidate_cache();
                }
                self.policy_epoch.fetch_max(*new_policy_epoch, Ordering::AcqRel);
            }
            WalOp::RevokeGrant {
                principal_id,
                revoked_rule_id,
                new_caller_grant_epoch,
                ..
            } => {
                match revoked_rule_id.as_deref() {
                    None => self.revoke_principal(principal_id, None),
                    Some(s) => match s.parse::<u32>() {
                        Ok(rule_ref) => self.revoke_principal(principal_id, Some(rule_ref)),
                        // Fail closed: non-numeric rule ids globally revoke the principal
                        // (matching WAL tail mask behavior so checkpointing never resurrects access).
                        Err(_) => self.revoke_principal(principal_id, None),
                    },
                }
                self.caller_grant_epoch
                    .fetch_max(*new_caller_grant_epoch, Ordering::AcqRel);
            }
            WalOp::GrantPrincipal {
                principal_id,
                acl_ref,
                new_caller_grant_epoch,
                ..
            } => {
                self.grant_principal(principal_id, *acl_ref);
                self.caller_grant_epoch
                    .fetch_max(*new_caller_grant_epoch, Ordering::AcqRel);
            }
            WalOp::PutPage { .. } | WalOp::DeletePage { .. } | WalOp::PurgePage { .. } => {
                let mut st = self.state.write().unwrap();
                self.slot_epoch.fetch_add(1, Ordering::AcqRel);
                st.cache.clear();
            }
            _ => {}
        }
    }

    /// Returns true if principal (or its member: / bare alias) was globally revoked
    /// in either the persisted ACL state or the active WAL tail mask.
    pub fn is_principal_revoked(&self, principal: &str, snap: &ConsistentSnapshot) -> bool {
        let bare = principal.strip_prefix("member:").unwrap_or(principal);
        let with_prefix = format!("member:{bare}");
        if snap.wal_tail_mask.revoked_principals.contains_key(principal)
            || snap.wal_tail_mask.revoked_principals.contains_key(bare)
            || snap.wal_tail_mask.revoked_principals.contains_key(&with_prefix)
        {
            return true;
        }
        let st = self.state.read().unwrap();
        st.revoked_principals.contains(principal)
            || st.revoked_principals.contains(bare)
            || st.revoked_principals.contains(&with_prefix)
    }

    fn tail_has_active_regrant(
        snap: &ConsistentSnapshot,
        principal: &str,
        bare: &str,
        with_prefix: &str,
        acl_ref: u32,
    ) -> bool {
        let has_regrant = snap
            .wal_tail_mask
            .regranted_rule_grants
            .contains_key(&(principal.to_string(), acl_ref))
            || snap
                .wal_tail_mask
                .regranted_rule_grants
                .contains_key(&(bare.to_string(), acl_ref))
            || snap
                .wal_tail_mask
                .regranted_rule_grants
                .contains_key(&(with_prefix.to_string(), acl_ref));
        has_regrant
            && !snap
                .wal_tail_mask
                .is_rule_grant_revoked_since(principal, acl_ref, 0)
    }

    fn effective_acl_sets(
        st: &AclState,
        principal: &str,
        bare: &str,
        with_prefix: &str,
        snap: &ConsistentSnapshot,
        ignore_grant: bool,
    ) -> (BTreeSet<u32>, BTreeSet<u32>, BTreeSet<u32>, HashMap<u32, bool>) {
        let persisted_globally_revoked = st.revoked_principals.contains(principal)
            || st.revoked_principals.contains(bare)
            || st.revoked_principals.contains(with_prefix);
        let tail_globally_revoked = !ignore_grant
            && (snap.wal_tail_mask.revoked_principals.contains_key(principal)
                || snap.wal_tail_mask.revoked_principals.contains_key(bare)
                || snap
                    .wal_tail_mask
                    .revoked_principals
                    .contains_key(with_prefix));

        let mut all_refs: BTreeSet<u32> = st.policies.keys().copied().collect();
        for alias in [principal, bare, with_prefix] {
            if let Some(grants) = st.caller_grants.get(alias) {
                all_refs.extend(grants.iter().copied());
            }
        }
        if !ignore_grant {
            all_refs.extend(snap.wal_tail_mask.acl_policy_overrides.keys().copied());
            for (p, r) in snap.wal_tail_mask.regranted_rule_grants.keys() {
                if p == principal || p == bare || p == with_prefix {
                    all_refs.insert(*r);
                }
            }
        }

        let mut pub_refs = BTreeSet::new();
        let mut non_pub_refs = BTreeSet::new();
        let mut granted_pub_refs = BTreeSet::new();
        let mut pub_map = HashMap::with_capacity(all_refs.len());

        for acl_ref in all_refs {
            let effective_rule: Option<AclPolicyRule> = if !ignore_grant
                && let Some(ov) = snap.wal_tail_mask.acl_policy_overrides.get(&acl_ref)
            {
                let mut allowed_principals = serde_json::from_str::<AclPolicyRule>(&ov.policy_json)
                    .map(|r| r.allowed_principals)
                    .unwrap_or_default();
                if st
                    .revoked_policy_denials
                    .contains(&(bare.to_string(), acl_ref))
                {
                    allowed_principals.remove(principal);
                    allowed_principals.remove(bare);
                    allowed_principals.remove(with_prefix);
                }
                Some(AclPolicyRule {
                    acl_ref,
                    is_public_world: ov.is_public_world,
                    allowed_principals,
                })
            } else {
                st.policies.get(&acl_ref).cloned()
            };

            let effective_public = effective_rule.as_ref().is_some_and(|r| r.is_public_world);
            if effective_rule.is_some() {
                pub_map.insert(acl_ref, effective_public);
            }
            if effective_public {
                pub_refs.insert(acl_ref);
            }

            let rule_revoked_in_tail = !ignore_grant
                && snap
                    .wal_tail_mask
                    .is_rule_grant_revoked_since(principal, acl_ref, 0);
            if rule_revoked_in_tail {
                continue;
            }

            let has_explicit_grant = if !ignore_grant
                && Self::tail_has_active_regrant(snap, principal, bare, with_prefix, acl_ref)
            {
                true
            } else if !ignore_grant && (persisted_globally_revoked || tail_globally_revoked) {
                false
            } else if let Some(ref rule) = effective_rule {
                Self::principal_has_grant_for_rule(
                    st,
                    principal,
                    bare,
                    with_prefix,
                    acl_ref,
                    rule,
                )
            } else {
                st.caller_grants
                    .get(principal)
                    .is_some_and(|g| g.contains(&acl_ref))
                    || st
                        .caller_grants
                        .get(bare)
                        .is_some_and(|g| g.contains(&acl_ref))
                    || st
                        .caller_grants
                        .get(with_prefix)
                        .is_some_and(|g| g.contains(&acl_ref))
            };

            if has_explicit_grant {
                if effective_public {
                    granted_pub_refs.insert(acl_ref);
                } else {
                    non_pub_refs.insert(acl_ref);
                }
            }
        }

        (pub_refs, non_pub_refs, granted_pub_refs, pub_map)
    }

    /// Returns only live pages explicitly granted to principal via a NON-public ACL rule
    /// (never including is_public_world read-only pages). Used to gate non-admin fact mutations.
    pub fn allowed_non_public_pages(
        &self,
        principal: &str,
        roaring: &DemandRoaringIndex,
        snap: &ConsistentSnapshot,
    ) -> io::Result<RoaringBitmap> {
        let (bare, with_prefix) = Self::principal_aliases(principal);
        let ignore_grant = self.bug_ignore_caller_grant_epoch.load(Ordering::SeqCst);
        let (_, allowed_refs, _, effective_public_map) = {
            let st = self.state.read().unwrap();
            Self::effective_acl_sets(&st, principal, bare, &with_prefix, snap, ignore_grant)
        };
        let live = roaring.live_pages(snap)?;
        let mut allowed = RoaringBitmap::new();
        for &r in &allowed_refs {
            allowed |= roaring.by_acl(r)?;
        }
        for (&slot, ov) in &snap.wal_tail_mask.policy_overrides {
            let effective_public = effective_public_map
                .get(&ov.acl_ref)
                .copied()
                .unwrap_or(ov.is_public_world);
            let can_write = !effective_public
                && !ov.is_public_world
                && allowed_refs.contains(&ov.acl_ref);
            if can_write {
                allowed.insert(slot);
            } else {
                allowed.remove(slot);
            }
        }
        allowed &= &live;
        Ok(allowed)
    }

    pub fn allowed_pages(
        &self,
        caller_id: Option<&str>,
        roaring: &DemandRoaringIndex,
        snap: &ConsistentSnapshot,
    ) -> io::Result<RoaringBitmap> {
        let Some(principal) = caller_id else {
            return roaring.live_pages(snap);
        };

        let (bare, with_prefix) = Self::principal_aliases(principal);
        let ignore_grant = self.bug_ignore_caller_grant_epoch.load(Ordering::SeqCst);
        let globally_revoked = !ignore_grant && self.is_principal_revoked(principal, snap);
        let slot_ep = self.slot_epoch.load(Ordering::Acquire);
        let roaring_id = roaring.instance_id();
        let roaring_gen = roaring.current_dirty_gen();
        let cache_key = if ignore_grant {
            (
                bare.to_string(),
                snap.policy_epoch,
                0_u64,
                slot_ep,
                roaring_id,
                roaring_gen,
            )
        } else {
            (
                bare.to_string(),
                snap.policy_epoch,
                snap.caller_grant_epoch,
                slot_ep,
                roaring_id,
                roaring_gen,
            )
        };

        let has_tail_acl_effects = !ignore_grant
            && (globally_revoked
                || !snap.wal_tail_mask.policy_overrides.is_empty()
                || !snap.wal_tail_mask.acl_policy_overrides.is_empty()
                || snap.wal_tail_mask.is_principal_revoked_since(principal, 0)
                || snap
                    .wal_tail_mask
                    .regranted_rule_grants
                    .keys()
                    .any(|(p, _)| p == principal || p == bare || p == &with_prefix));

        if !has_tail_acl_effects
            && let Some(cached) = self.state.read().unwrap().cache.get(&cache_key)
        {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            let mut bm = (**cached).clone();
            for &slot in &snap.wal_tail_mask.deleted_or_purged_slots {
                bm.remove(slot);
            }
            return Ok(bm);
        }

        self.cache_misses.fetch_add(1, Ordering::Relaxed);
        let (public_refs, non_public_refs, granted_pub_refs, effective_public_map) = {
            let st = self.state.read().unwrap();
            Self::effective_acl_sets(&st, principal, bare, &with_prefix, snap, ignore_grant)
        };

        let live = roaring.live_pages(snap)?;
        let pub_pages = roaring.public_pages_arc()?;
        let mut allowed = RoaringBitmap::new();
        for &r in &public_refs {
            let promoted_in_tail = !ignore_grant
                && r != 0
                && snap
                    .wal_tail_mask
                    .acl_policy_overrides
                    .get(&r)
                    .is_some_and(|ov| ov.is_public_world);
            if promoted_in_tail {
                allowed |= roaring.by_acl(r)?;
            } else {
                allowed |= roaring.by_acl(r)? & pub_pages.as_ref();
            }
        }
        for &r in &granted_pub_refs {
            allowed |= roaring.by_acl(r)?;
        }
        for &r in &non_public_refs {
            allowed |= roaring.by_acl(r)?;
        }
        for (&slot, ov) in &snap.wal_tail_mask.policy_overrides {
            let effective_acl_public = effective_public_map
                .get(&ov.acl_ref)
                .copied()
                .unwrap_or(ov.is_public_world);
            let can_see = if !ov.is_public_world || !effective_acl_public {
                non_public_refs.contains(&ov.acl_ref) || granted_pub_refs.contains(&ov.acl_ref)
            } else {
                true
            };
            if can_see {
                allowed.insert(slot);
            } else {
                allowed.remove(slot);
            }
        }
        allowed &= &live;

        let arc = Arc::new(allowed.clone());
        let epochs_caught_up = ignore_grant
            || (self.policy_epoch.load(Ordering::Acquire) >= snap.policy_epoch
                && self.caller_grant_epoch.load(Ordering::Acquire) >= snap.caller_grant_epoch);
        if !has_tail_acl_effects
            && snap.wal_tail_mask.deleted_or_purged_slots.is_empty()
            && epochs_caught_up
        {
            let mut st = self.state.write().unwrap();
            if self.slot_epoch.load(Ordering::Acquire) == slot_ep
                && roaring.current_dirty_gen() == roaring_gen
            {
                if st.cache.len() > 4096 {
                    st.cache.clear();
                }
                st.cache.insert(cache_key, arc);
            }
        }
        Ok(allowed)
    }

    pub fn counts(&self) -> (usize, usize) {
        let st = self.state.read().unwrap();
        let grants: usize = st.caller_grants.values().map(|s| s.len()).sum();
        (st.policies.len(), grants)
    }

    pub fn load_policy_public_map(root: &Path) -> io::Result<HashMap<u32, bool>> {
        let path = root.join("acl_state.bin");
        let mut out = HashMap::new();
        out.insert(0, true);
        if let Some(raw) = read_regular_optional_file(&path)? {
            let disk: AclStateDisk = serde_json::from_slice(&raw)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            if disk.version != 1 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsupported acl_state.bin version {}", disk.version),
                ));
            }
            for (k, v) in disk.policies {
                out.insert(k, v.is_public_world);
            }
        }
        Ok(out)
    }

    pub fn cache_stats(&self) -> (u64, u64) {
        (
            self.cache_hits.load(Ordering::Relaxed),
            self.cache_misses.load(Ordering::Relaxed),
        )
    }
}
