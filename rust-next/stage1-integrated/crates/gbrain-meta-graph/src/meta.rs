#![forbid(unsafe_code)]

use gbrain_contract::{ConsistentSnapshot, DurableFs, WalOp};
use serde::{Deserialize, Serialize};
use rustix::fs::{Mode, OFlags};
use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::fs::{DirBuilder, File};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

pub const FLAG_PUBLIC_WORLD: u16 = 1 << 0;
pub const FLAG_DELETED: u16 = 1 << 1;
pub const FLAG_PURGED: u16 = 1 << 2;
pub const FLAG_OVERSIZED: u16 = 1 << 3;
pub const FLAG_MEMBER_PAGE: u16 = 1 << 4;
pub const FLAG_NEEDS_REDERIVE: u16 = 1 << 5;
pub const FLAG_QUARANTINED: u16 = 1 << 6;
pub const FLAG_COMPRESSED: u16 = 1 << 7;

/// Fixed 64-byte on-disk page metadata record read on demand via `FileExt::read_at`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FixedPageMeta {
    pub page_id: u64,
    pub revision: u64,
    pub effective_date_us: i64,
    pub deleted_at_us: i64,
    pub body_offset: u64,
    pub body_len: u32,
    pub acl_ref: u32,
    pub first_chunk_id: u32,
    pub slug_offset: u32,
    pub type_id: u16,
    pub source_id: u16,
    pub chunk_count: u16,
    pub flags: u16,
}

impl FixedPageMeta {
    pub const ENCODED_BYTES: usize = 64;

    pub fn encode(self) -> [u8; Self::ENCODED_BYTES] {
        let mut b = [0_u8; Self::ENCODED_BYTES];
        b[0..8].copy_from_slice(&self.page_id.to_le_bytes());
        b[8..16].copy_from_slice(&self.revision.to_le_bytes());
        b[16..24].copy_from_slice(&self.effective_date_us.to_le_bytes());
        b[24..32].copy_from_slice(&self.deleted_at_us.to_le_bytes());
        b[32..40].copy_from_slice(&self.body_offset.to_le_bytes());
        b[40..44].copy_from_slice(&self.body_len.to_le_bytes());
        b[44..48].copy_from_slice(&self.acl_ref.to_le_bytes());
        b[48..52].copy_from_slice(&self.first_chunk_id.to_le_bytes());
        b[52..56].copy_from_slice(&self.slug_offset.to_le_bytes());
        b[56..58].copy_from_slice(&self.type_id.to_le_bytes());
        b[58..60].copy_from_slice(&self.source_id.to_le_bytes());
        b[60..62].copy_from_slice(&self.chunk_count.to_le_bytes());
        b[62..64].copy_from_slice(&self.flags.to_le_bytes());
        b
    }

    pub fn decode(b: &[u8; Self::ENCODED_BYTES]) -> Self {
        Self {
            page_id: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            revision: u64::from_le_bytes(b[8..16].try_into().unwrap()),
            effective_date_us: i64::from_le_bytes(b[16..24].try_into().unwrap()),
            deleted_at_us: i64::from_le_bytes(b[24..32].try_into().unwrap()),
            body_offset: u64::from_le_bytes(b[32..40].try_into().unwrap()),
            body_len: u32::from_le_bytes(b[40..44].try_into().unwrap()),
            acl_ref: u32::from_le_bytes(b[44..48].try_into().unwrap()),
            first_chunk_id: u32::from_le_bytes(b[48..52].try_into().unwrap()),
            slug_offset: u32::from_le_bytes(b[52..56].try_into().unwrap()),
            type_id: u16::from_le_bytes([b[56], b[57]]),
            source_id: u16::from_le_bytes([b[58], b[59]]),
            chunk_count: u16::from_le_bytes([b[60], b[61]]),
            flags: u16::from_le_bytes([b[62], b[63]]),
        }
    }

    #[inline]
    pub fn is_unallocated_gap(&self) -> bool {
        self.page_id == 0 && self.body_len == 0 && self.flags == 0
    }

    #[inline]
    pub fn is_live(&self) -> bool {
        !self.is_unallocated_gap()
            && (self.flags & (FLAG_DELETED | FLAG_PURGED)) == 0
            && self.deleted_at_us == 0
    }

    #[inline]
    pub fn is_quarantined(&self) -> bool {
        (self.flags & FLAG_QUARANTINED) != 0
    }

    #[inline]
    pub fn is_public_world(&self) -> bool {
        (self.flags & FLAG_PUBLIC_WORLD) != 0
    }
}

const _: () = assert!(FixedPageMeta::ENCODED_BYTES == 64);

#[inline]
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    if h == 0 { 1 } else { h }
}

/// Normalized v353 origin path: `lower(replace(source_path, '\\', '/'))`.
pub fn normalize_origin_path(source_id: &str, source_path: &str) -> String {
    let folded = source_path.replace('\\', "/").to_lowercase();
    format!("{source_id}\0{folded}")
}

#[derive(Debug, Clone)]
pub struct MetaBuildEntry {
    pub dense_slot: u32,
    pub page_id: u64,
    pub revision: u64,
    pub effective_date_us: i64,
    pub deleted_at_us: i64,
    pub slug: String,
    pub title: String,
    pub body: String,
    pub acl_ref: u32,
    pub type_id: u16,
    pub source_id: u16,
    pub first_chunk_id: u32,
    pub chunk_count: u16,
    pub flags: u16,
}

#[derive(Debug, Clone)]
pub struct PageView {
    pub dense_slot: u32,
    pub page_id: u64,
    pub revision: u64,
    pub slug: String,
    pub title: String,
    pub body: String,
    pub acl_ref: u32,
    pub type_id: u16,
    pub source_id: u16,
    pub is_public_world: bool,
    pub is_deleted: bool,
    pub is_quarantined: bool,
    pub chunk_count: u16,
}

#[derive(Debug, Clone)]
struct OverlayPage {
    meta: FixedPageMeta,
    write_seq: u64,
    slug: String,
    title: String,
    body: String,
    source_name: String,
    _page_type_name: String,
}

/// Persisted authoritative chunk tuple: `(chunk_id, section_id, emb_state, text)`.
pub type AuthoritativeChunkRecord = (u64, u16, u8, String);

/// Canonical `(source_id, slug)` lookup key preserving backward compatibility for `"default"`.
pub fn scoped_slug_key(source_id: &str, slug: &str) -> String {
    if source_id.is_empty() || source_id == "default" {
        slug.to_string()
    } else {
        format!("{source_id}\x1f{slug}")
    }
}

struct MetaOverlay {
    pages_by_slot: HashMap<u32, OverlayPage>,
    slot_by_slug: HashMap<String, u32>,
    origin_index: HashMap<String, (u32, bool)>,
    deleted_disk_slots: HashMap<u32, i64>,
    purged_disk_slots: HashSet<u32>,
    purge_compaction_gen: u64,
    purge_compacted_gen: u64,
    policy_disk_updates: HashMap<u32, (u32, bool)>,
    acl_policy_public: HashMap<u32, bool>,
    acl_policies_dirty: bool,
    acl_policies_gen: u64,
    acl_policies_persisted_gen: u64,
    authoritative_chunks: HashMap<u32, Vec<AuthoritativeChunkRecord>>,
    chunks_dirty: bool,
    chunks_gen: u64,
    chunks_persisted_gen: u64,
    slug_deltas_dirty: bool,
    slug_deltas_gen: u64,
    slug_deltas_persisted_gen: u64,
    dicts_dirty: bool,
    dicts_gen: u64,
    dicts_persisted_gen: u64,
    next_write_seq: u64,
    type_names: HashMap<String, u16>,
    source_names: HashMap<String, u16>,
    next_slot: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MetaGenPointer {
    generation: u64,
    meta_fixed: String,
    slug_pool: String,
    bodies: String,
    #[serde(default)]
    slug_hash: Option<String>,
    #[serde(default)]
    meta_dicts: Option<String>,
    #[serde(default)]
    slug_deltas: Option<String>,
    #[serde(default)]
    chunks_auth: Option<String>,
    #[serde(default)]
    meta_acl_policies: Option<String>,
}

struct MetaSidecarNames {
    meta_dicts: String,
    meta_dicts_required: bool,
    slug_deltas: String,
    chunks_auth: String,
    meta_acl_policies: String,
}

fn validate_meta_gen_filename(name: &str) -> io::Result<()> {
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
            format!("invalid filename in meta_gen.json: {name}"),
        ));
    }
    Ok(())
}

fn load_meta_gen_pointer(root: &Path) -> io::Result<Option<MetaGenPointer>> {
    let ptr_path = root.join("meta_gen.json");
    let Some(raw) = read_regular_optional_file(&ptr_path)? else {
        return Ok(None);
    };
    let ptr: MetaGenPointer = serde_json::from_slice(&raw).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt meta_gen.json: {e}"),
        )
    })?;
    for name in [&ptr.meta_fixed, &ptr.slug_pool, &ptr.bodies] {
        validate_meta_gen_filename(name)?;
    }
    for name in [
        &ptr.slug_hash,
        &ptr.meta_dicts,
        &ptr.slug_deltas,
        &ptr.chunks_auth,
        &ptr.meta_acl_policies,
    ]
    .into_iter()
    .flatten()
    {
        validate_meta_gen_filename(name)?;
    }
    Ok(Some(ptr))
}

fn sidecar_names_from_ptr(ptr: Option<&MetaGenPointer>) -> MetaSidecarNames {
    if let Some(p) = ptr {
        MetaSidecarNames {
            meta_dicts_required: p.meta_dicts.is_some(),
            meta_dicts: p
                .meta_dicts
                .clone()
                .unwrap_or_else(|| "meta_dicts.json".to_string()),
            slug_deltas: p
                .slug_deltas
                .clone()
                .unwrap_or_else(|| "slug_deltas.bin".to_string()),
            chunks_auth: p
                .chunks_auth
                .clone()
                .unwrap_or_else(|| "chunks_auth.json".to_string()),
            meta_acl_policies: p
                .meta_acl_policies
                .clone()
                .unwrap_or_else(|| "meta_acl_policies.json".to_string()),
        }
    } else {
        MetaSidecarNames {
            meta_dicts: "meta_dicts.json".to_string(),
            meta_dicts_required: false,
            slug_deltas: "slug_deltas.bin".to_string(),
            chunks_auth: "chunks_auth.json".to_string(),
            meta_acl_policies: "meta_acl_policies.json".to_string(),
        }
    }
}

fn active_meta_sidecar_names(root: &Path) -> io::Result<MetaSidecarNames> {
    let ptr = load_meta_gen_pointer(root)?;
    Ok(sidecar_names_from_ptr(ptr.as_ref()))
}

/// Returns active crash-atomic `(meta_fixed, slug_pool, bodies)` paths for `root`.
pub fn active_meta_paths(root: &Path) -> io::Result<(PathBuf, PathBuf, PathBuf)> {
    if let Some(ptr) = load_meta_gen_pointer(root)? {
        Ok((
            root.join(ptr.meta_fixed),
            root.join(ptr.slug_pool),
            root.join(ptr.bodies),
        ))
    } else {
        Ok((
            root.join("meta_fixed.bin"),
            root.join("slug_pool.bin"),
            root.join("bodies.bin"),
        ))
    }
}

/// Returns the active crash-atomic `slug_hash` path referenced by `meta_gen.json` (or legacy `slug_hash.bin`).
pub fn active_slug_hash_path(root: &Path) -> io::Result<PathBuf> {
    if let Some(ptr) = load_meta_gen_pointer(root)?
        && let Some(sh) = ptr.slug_hash
    {
        return Ok(root.join(sh));
    }
    Ok(root.join("slug_hash.bin"))
}

fn build_slug_hash_bytes(entries: &[(u64, u32, u32)]) -> Vec<u8> {
    let cap = (entries.len().saturating_mul(2)).max(16).next_power_of_two();
    let mask = cap - 1;
    let mut hash_buf = vec![0_u8; cap * 16];
    for &(h, dense_slot, slug_off) in entries {
        if h == 0 {
            continue;
        }
        let mut idx = (h as usize) & mask;
        loop {
            let ho = idx * 16;
            let existing = u64::from_le_bytes(hash_buf[ho..ho + 8].try_into().unwrap());
            if existing == 0 {
                hash_buf[ho..ho + 8].copy_from_slice(&h.to_le_bytes());
                hash_buf[ho + 8..ho + 12].copy_from_slice(&dense_slot.to_le_bytes());
                hash_buf[ho + 12..ho + 16].copy_from_slice(&slug_off.to_le_bytes());
                break;
            }
            idx = (idx + 1) & mask;
        }
    }
    hash_buf
}

#[derive(Default)]
struct MetaGenerationHandles {
    meta_file: Option<Arc<File>>,
    slug_hash_file: Option<Arc<File>>,
    slug_pool_file: Option<Arc<File>>,
    bodies_file: Option<Arc<File>>,
    disk_slot_count: u32,
    hash_table_cap: u64,
}

enum SlotRecord {
    Overlay {
        page: OverlayPage,
        acl_policy_public: Option<bool>,
    },
    Disk {
        handles: Arc<MetaGenerationHandles>,
        meta: FixedPageMeta,
        acl_policy_public: Option<bool>,
    },
}

/// Pure-safe demand-paged 64B FixedPageMeta + open-addressed slug hash + LZ4 body store.
/// Never loads full PAGE_META into RAM at `open()`.
/// All generation file handles (`meta_fixed`, `slug_pool`, `bodies`, `slug_hash`) and
/// dimensions are bundled inside one `Arc<MetaGenerationHandles>` swapped atomically under a
/// single `RwLock` so concurrent readers never mix files across generations.
pub struct DemandMetaStore {
    root: PathBuf,
    handles: RwLock<Arc<MetaGenerationHandles>>,
    generation_lock: Mutex<()>,
    overlay: RwLock<MetaOverlay>,
}

impl DemandMetaStore {
    #[inline]
    fn handles_arc(&self) -> Arc<MetaGenerationHandles> {
        Arc::clone(&self.handles.read().unwrap())
    }

    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        ensure_dir_for_open(&root)?;
        let meta_gen_ptr = load_meta_gen_pointer(&root)?;
        let sidecars = sidecar_names_from_ptr(meta_gen_ptr.as_ref());
        let has_meta_gen = meta_gen_ptr.is_some();
        let slug_hash_required = meta_gen_ptr
            .as_ref()
            .is_some_and(|p| p.slug_hash.is_some());
        let (meta_path, slug_pool_path, bodies_path, slug_hash_path) =
            if let Some(ptr) = meta_gen_ptr {
                let sh = ptr
                    .slug_hash
                    .map(|n| root.join(n))
                    .unwrap_or_else(|| root.join("slug_hash.bin"));
                (
                    root.join(ptr.meta_fixed),
                    root.join(ptr.slug_pool),
                    root.join(ptr.bodies),
                    sh,
                )
            } else {
                (
                    root.join("meta_fixed.bin"),
                    root.join("slug_pool.bin"),
                    root.join("bodies.bin"),
                    root.join("slug_hash.bin"),
                )
            };

        let open_regular = |p: &Path, required: bool, label: &str| -> io::Result<Option<File>> {
            match open_regular_optional_file(p)? {
                Some(f) => Ok(Some(f)),
                None if required => Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("missing required meta generation file {label}: {}", p.display()),
                )),
                None => Ok(None),
            }
        };

        let (meta_file, disk_slot_count) =
            if let Some(f) = open_regular(&meta_path, has_meta_gen, "meta_fixed")? {
                let len = f.metadata()?.len();
                let stride = FixedPageMeta::ENCODED_BYTES as u64;
                if len % stride != 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "corrupt meta_fixed file {}: length {len} not aligned to {stride} bytes",
                            meta_path.display()
                        ),
                    ));
                }
                let count = u32::try_from(len / stride).map_err(|_| {
                    io::Error::new(io::ErrorKind::InvalidData, "meta_fixed slot count overflow")
                })?;
                (Some(Arc::new(f)), count)
            } else {
                (None, 0)
            };

        let (slug_hash_file, hash_table_cap) =
            if let Some(f) = open_regular(&slug_hash_path, slug_hash_required, "slug_hash")? {
                let len = f.metadata()?.len();
                if len == 0 || len % 16 != 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("corrupt slug_hash.bin: length {len} not a positive multiple of 16"),
                    ));
                }
                let cap = len / 16;
                if !cap.is_power_of_two() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("corrupt slug_hash.bin: capacity {cap} is not a power of two"),
                    ));
                }
                (Some(Arc::new(f)), cap)
            } else {
                (None, 0)
            };

        let require_companions = has_meta_gen || disk_slot_count > 0;
        let slug_pool_file =
            open_regular(&slug_pool_path, require_companions, "slug_pool")?.map(Arc::new);
        let bodies_file =
            open_regular(&bodies_path, require_companions, "bodies")?.map(Arc::new);

        let mut type_names = HashMap::new();
        let mut source_names = HashMap::new();
        let dict_path = root.join(&sidecars.meta_dicts);
        let dict_raw = match read_regular_optional_file(&dict_path)? {
            Some(raw) => Some(raw),
            None if sidecars.meta_dicts_required => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required meta_dicts generation file: {}",
                        dict_path.display()
                    ),
                ));
            }
            None => None,
        };
        let dict_exists = dict_raw.is_some();
        if let Some(raw) = dict_raw {
            let (t, s) =
                serde_json::from_slice::<(HashMap<String, u16>, HashMap<String, u16>)>(&raw)
                    .map_err(|e| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("corrupt {}: {e}", sidecars.meta_dicts),
                        )
                    })?;
            type_names = t;
            source_names = s;
        }

        let mut acl_policy_public = Self::load_acl_policies_file(&root.join(&sidecars.meta_acl_policies))?;
        if path_exists_no_symlink(&root.join("acl_state.bin"))? {
            let acl_map = crate::roaring_idx::Policy5AclCache::load_policy_public_map(&root)?;
            for (acl_ref, is_pub) in acl_map {
                acl_policy_public.entry(acl_ref).or_insert(is_pub);
            }
        }

        let slot_by_slug = Self::load_slug_deltas(&root.join(&sidecars.slug_deltas))?;
        let authoritative_chunks = Self::load_authoritative_chunks_file(&root.join(&sidecars.chunks_auth))?;

        Ok(Self {
            root,
            handles: RwLock::new(Arc::new(MetaGenerationHandles {
                meta_file,
                slug_hash_file,
                slug_pool_file,
                bodies_file,
                disk_slot_count,
                hash_table_cap,
            })),
            generation_lock: Mutex::new(()),
            overlay: RwLock::new(MetaOverlay {
                pages_by_slot: HashMap::new(),
                slot_by_slug,
                origin_index: HashMap::new(),
                deleted_disk_slots: HashMap::new(),
                purged_disk_slots: HashSet::new(),
                purge_compaction_gen: 0,
                purge_compacted_gen: 0,
                policy_disk_updates: HashMap::new(),
                acl_policy_public,
                acl_policies_dirty: false,
                acl_policies_gen: 0,
                acl_policies_persisted_gen: 0,
                authoritative_chunks,
                chunks_dirty: false,
                chunks_gen: 0,
                chunks_persisted_gen: 0,
                slug_deltas_dirty: false,
                slug_deltas_gen: 0,
                slug_deltas_persisted_gen: 0,
                dicts_dirty: !dict_exists,
                dicts_gen: u64::from(!dict_exists),
                dicts_persisted_gen: 0,
                next_write_seq: 1,
                type_names,
                source_names,
                next_slot: disk_slot_count,
            }),
        })
    }

    /// Streams a sorted slice of pages to `meta_fixed.bin`, `slug_hash.bin`, `slug_pool.bin`,
    /// and LZ4-compressed `bodies.bin` with bounded RAM (no full-corpus hash map retention).
    pub fn build_from_entries(
        root: impl AsRef<Path>,
        entries: &[MetaBuildEntry],
        type_names: &HashMap<String, u16>,
        source_names: &HashMap<String, u16>,
    ) -> io::Result<Self> {
        let max_slot = entries.iter().map(|e| e.dense_slot + 1).max().unwrap_or(0);
        Self::build_from_iter(root, max_slot, entries.iter().cloned(), type_names, source_names)
    }

    /// True O(1)-body-RAM streaming metadata builder (enables 782k+ pages under 4 GiB cgroups).
    pub fn build_from_iter<I>(
        root: impl AsRef<Path>,
        max_slot: u32,
        entries: I,
        type_names: &HashMap<String, u16>,
        source_names: &HashMap<String, u16>,
    ) -> io::Result<Self>
    where
        I: IntoIterator<Item = MetaBuildEntry>,
    {
        let root = root.as_ref();
        ensure_dir_0700(root)?;
        let cap = ((max_slot as u64).max(16) * 2).next_power_of_two();

        let prev_gen_ptr = load_meta_gen_pointer(root)?;
        let next_gen = prev_gen_ptr.as_ref().map(|p| p.generation + 1).unwrap_or(0);
        let next_meta_name = format!("meta_fixed.gen{next_gen}.bin");
        let next_slug_name = format!("slug_pool.gen{next_gen}.bin");
        let next_bodies_name = format!("bodies.gen{next_gen}.bin");
        let next_slug_hash_name = format!("slug_hash.gen{next_gen}.bin");
        let next_dicts_name = format!("meta_dicts.gen{next_gen}.json");
        let next_slug_deltas_name = format!("slug_deltas.gen{next_gen}.bin");
        let next_chunks_auth_name = format!("chunks_auth.gen{next_gen}.json");
        let next_acl_policies_name = format!("meta_acl_policies.gen{next_gen}.json");

        let mut fixed_buf = vec![0_u8; (max_slot as usize) * FixedPageMeta::ENCODED_BYTES];
        let mut hash_buf = vec![0_u8; (cap as usize) * 16];
        let (slug_tmp_path, slug_file) = create_unique_tmp_0600_nofollow(root, &next_slug_name)?;
        let mut slug_guard = TmpFileGuard::new(slug_tmp_path);
        let (bodies_tmp_path, bodies_file) =
            create_unique_tmp_0600_nofollow(root, &next_bodies_name)?;
        let mut bodies_guard = TmpFileGuard::new(bodies_tmp_path);
        let mut slug_pool = io::BufWriter::new(slug_file);
        let mut bodies_out = io::BufWriter::new(bodies_file);

        let mut slug_pos: u32 = 0;
        let mut body_pos: u64 = 0;
        let mask = (cap - 1) as usize;

        for e in entries {
            let slug_bytes = e.slug.as_bytes();
            let slug_off = slug_pos;
            let slug_len = slug_bytes.len().min(u16::MAX as usize) as u16;
            slug_pool.write_all(&slug_len.to_le_bytes())?;
            slug_pool.write_all(&slug_bytes[..slug_len as usize])?;
            slug_pos = slug_pos.saturating_add(2 + u32::from(slug_len));

            // Pack title + body into LZ4-compressed blob: [title_len: u16][title][body]
            let title_bytes = e.title.as_bytes();
            let tlen = title_bytes.len().min(u16::MAX as usize) as u16;
            let mut raw_payload = Vec::with_capacity(2 + tlen as usize + e.body.len());
            raw_payload.extend_from_slice(&tlen.to_le_bytes());
            raw_payload.extend_from_slice(&title_bytes[..tlen as usize]);
            raw_payload.extend_from_slice(e.body.as_bytes());
            let compressed = lz4_flex::compress_prepend_size(&raw_payload);
            let body_off = body_pos;
            let body_len = compressed.len() as u32;
            bodies_out.write_all(&compressed)?;
            body_pos += u64::from(body_len);

            let fm = FixedPageMeta {
                page_id: e.page_id,
                revision: e.revision,
                effective_date_us: e.effective_date_us,
                deleted_at_us: e.deleted_at_us,
                body_offset: body_off,
                body_len,
                acl_ref: e.acl_ref,
                first_chunk_id: e.first_chunk_id,
                slug_offset: slug_off,
                type_id: e.type_id,
                source_id: e.source_id,
                chunk_count: e.chunk_count,
                flags: e.flags | FLAG_COMPRESSED,
            };
            let off = (e.dense_slot as usize) * FixedPageMeta::ENCODED_BYTES;
            fixed_buf[off..off + FixedPageMeta::ENCODED_BYTES].copy_from_slice(&fm.encode());

            // Insert into open-addressed 16-byte slug hash table
            let h = fnv1a_64(slug_bytes);
            let mut idx = (h as usize) & mask;
            loop {
                let ho = idx * 16;
                let existing = u64::from_le_bytes(hash_buf[ho..ho + 8].try_into().unwrap());
                if existing == 0 {
                    hash_buf[ho..ho + 8].copy_from_slice(&h.to_le_bytes());
                    hash_buf[ho + 8..ho + 12].copy_from_slice(&e.dense_slot.to_le_bytes());
                    hash_buf[ho + 12..ho + 16].copy_from_slice(&slug_off.to_le_bytes());
                    break;
                }
                idx = (idx + 1) & mask;
            }
        }

        slug_pool.flush()?;
        gbrain_wal::fs::sync_file_strict(slug_pool.get_ref())?;
        drop(slug_pool);
        bodies_out.flush()?;
        gbrain_wal::fs::sync_file_strict(bodies_out.get_ref())?;
        drop(bodies_out);

        write_atomic_file_synced(root, &next_meta_name, &fixed_buf)?;
        write_atomic_file_synced(root, &next_slug_hash_name, &hash_buf)?;
        std::fs::rename(slug_guard.path(), root.join(&next_slug_name))?;
        slug_guard.disarm();
        std::fs::rename(bodies_guard.path(), root.join(&next_bodies_name))?;
        bodies_guard.disarm();
        let dict_json = serde_json::to_vec(&(type_names, source_names))
            .map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(root, &next_dicts_name, &dict_json)?;

        let next_ptr = MetaGenPointer {
            generation: next_gen,
            meta_fixed: next_meta_name.clone(),
            slug_pool: next_slug_name.clone(),
            bodies: next_bodies_name.clone(),
            slug_hash: Some(next_slug_hash_name.clone()),
            meta_dicts: Some(next_dicts_name.clone()),
            slug_deltas: Some(next_slug_deltas_name.clone()),
            chunks_auth: Some(next_chunks_auth_name.clone()),
            meta_acl_policies: Some(next_acl_policies_name.clone()),
        };
        let ptr_json =
            serde_json::to_vec(&next_ptr).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(root, "meta_gen.json", &ptr_json)?;

        for stale in [
            "meta_dicts.json",
            "slug_deltas.bin",
            "chunks_auth.json",
            "meta_acl_policies.json",
            "meta_fixed.bin",
            "slug_pool.bin",
            "bodies.bin",
            "slug_hash.bin",
        ] {
            remove_file_if_exists(&root.join(stale))?;
        }
        if let Some(prev) = prev_gen_ptr {
            for old_name in [prev.meta_fixed, prev.slug_pool, prev.bodies]
                .into_iter()
                .chain(prev.slug_hash)
                .chain(prev.meta_dicts)
                .chain(prev.slug_deltas)
                .chain(prev.chunks_auth)
                .chain(prev.meta_acl_policies)
            {
                if old_name != next_meta_name
                    && old_name != next_slug_name
                    && old_name != next_bodies_name
                    && old_name != next_slug_hash_name
                    && old_name != next_dicts_name
                    && old_name != next_slug_deltas_name
                    && old_name != next_chunks_auth_name
                    && old_name != next_acl_policies_name
                {
                    remove_file_if_exists(&root.join(old_name))?;
                }
            }
        }
        sync_dir_path(root)?;

        Self::open_or_empty(root)
    }

    pub fn intern_type(&self, name: &str) -> u16 {
        let mut ov = self.overlay.write().unwrap();
        if let Some(&id) = ov.type_names.get(name) {
            return id;
        }
        let id = ov.type_names.len() as u16;
        ov.type_names.insert(name.to_string(), id);
        ov.dicts_gen += 1;
        ov.dicts_dirty = true;
        id
    }

    pub fn lookup_type_id(&self, name: &str) -> Option<u16> {
        self.overlay.read().unwrap().type_names.get(name).copied()
    }

    pub fn intern_source(&self, name: &str) -> u16 {
        let mut ov = self.overlay.write().unwrap();
        if let Some(&id) = ov.source_names.get(name) {
            return id;
        }
        let id = ov.source_names.len() as u16;
        ov.source_names.insert(name.to_string(), id);
        ov.dicts_gen += 1;
        ov.dicts_dirty = true;
        id
    }

    pub fn lookup_source_id(&self, name: &str) -> Option<u16> {
        self.overlay.read().unwrap().source_names.get(name).copied()
    }

    pub fn allocate_slot(&self) -> u32 {
        let mut ov = self.overlay.write().unwrap();
        let s = ov.next_slot;
        ov.next_slot += 1;
        s
    }

    pub fn slot_count(&self) -> u32 {
        let disk = self.handles_arc().disk_slot_count;
        let next = self.overlay.read().unwrap().next_slot;
        disk.max(next)
    }

    /// Applies a WAL op into the in-memory WAL-tail overlay for immediate snapshot visibility.
    pub fn apply_wal_op(&self, op: &WalOp) {
        match op {
            WalOp::PutPage {
                dense_slot,
                page_id,
                source_id,
                slug,
                title,
                page_type,
                body,
                acl_ref,
                is_public_world,
                member_owner_id,
                effective_date_us,
                revision,
                chunks,
                ..
            } => {
                let type_id = self.intern_type(page_type);
                let src_id = self.intern_source(source_id);
                let mut ov = self.overlay.write().unwrap();
                let effective_public =
                    *is_public_world && ov.acl_policy_public.get(acl_ref).copied().unwrap_or(true);
                let mut flags = 0_u16;
                if effective_public {
                    flags |= FLAG_PUBLIC_WORLD;
                }
                if member_owner_id.is_some() || slug.starts_with("memory/members/") {
                    flags |= FLAG_MEMBER_PAGE;
                }
                if chunks.len() >= 32 {
                    flags |= FLAG_OVERSIZED;
                }
                if !chunks.is_empty()
                    && chunks
                        .iter()
                        .all(|c| c.emb_state == crate::EMB_QUARANTINED)
                {
                    flags |= FLAG_QUARANTINED;
                }
                let fm = FixedPageMeta {
                    page_id: *page_id,
                    revision: *revision,
                    effective_date_us: *effective_date_us,
                    deleted_at_us: 0,
                    body_offset: 0,
                    body_len: body.len() as u32,
                    acl_ref: *acl_ref,
                    first_chunk_id: chunks.first().map(|c| c.chunk_id as u32).unwrap_or(0),
                    slug_offset: 0,
                    type_id,
                    source_id: src_id,
                    chunk_count: chunks.len() as u16,
                    flags,
                };
                ov.next_slot = ov.next_slot.max(*dense_slot + 1);
                ov.deleted_disk_slots.remove(dense_slot);
                ov.purged_disk_slots.remove(dense_slot);
                ov.policy_disk_updates.remove(dense_slot);
                ov.slot_by_slug.retain(|_, v| *v != *dense_slot);
                ov.slot_by_slug
                    .insert(scoped_slug_key(source_id, slug), *dense_slot);
                ov.slug_deltas_gen += 1;
                ov.slug_deltas_dirty = true;
                ov.authoritative_chunks.insert(
                    *dense_slot,
                    chunks
                        .iter()
                        .map(|c| (c.chunk_id, c.section_id, c.emb_state, c.text.clone()))
                        .collect(),
                );
                ov.chunks_gen += 1;
                ov.chunks_dirty = true;
                let wseq = ov.next_write_seq;
                ov.next_write_seq += 1;
                ov.origin_index
                    .insert(normalize_origin_path(source_id, slug), (*dense_slot, true));
                ov.pages_by_slot.insert(
                    *dense_slot,
                    OverlayPage {
                        meta: fm,
                        write_seq: wseq,
                        slug: slug.clone(),
                        title: title.clone(),
                        body: body.clone(),
                        source_name: source_id.clone(),
                        _page_type_name: page_type.clone(),
                    },
                );
            }
            WalOp::DeletePage {
                dense_slot,
                deleted_at_us,
                ..
            } => {
                let mut ov = self.overlay.write().unwrap();
                let wseq = ov.next_write_seq;
                ov.next_write_seq += 1;
                if let Some(p) = ov.pages_by_slot.get_mut(dense_slot) {
                    p.meta.deleted_at_us = *deleted_at_us;
                    p.meta.flags |= FLAG_DELETED;
                    p.write_seq = wseq;
                    let key = normalize_origin_path(&p.source_name, &p.slug);
                    ov.origin_index.insert(key, (*dense_slot, false));
                }
                ov.deleted_disk_slots.insert(*dense_slot, *deleted_at_us);
                if ov.authoritative_chunks.remove(dense_slot).is_some() {
                    ov.chunks_gen += 1;
                    ov.chunks_dirty = true;
                }
                let prev_len = ov.slot_by_slug.len();
                ov.slot_by_slug.retain(|_, v| *v != *dense_slot);
                if ov.slot_by_slug.len() != prev_len {
                    ov.slug_deltas_gen += 1;
                    ov.slug_deltas_dirty = true;
                }
            }
            WalOp::PurgePage { dense_slot, .. } => {
                let mut ov = self.overlay.write().unwrap();
                if let Some(p) = ov.pages_by_slot.remove(dense_slot) {
                    ov.origin_index
                        .remove(&normalize_origin_path(&p.source_name, &p.slug));
                }
                ov.deleted_disk_slots.remove(dense_slot);
                ov.purged_disk_slots.insert(*dense_slot);
                ov.purge_compaction_gen += 1;
                ov.policy_disk_updates.remove(dense_slot);
                if ov.authoritative_chunks.remove(dense_slot).is_some() {
                    ov.chunks_gen += 1;
                    ov.chunks_dirty = true;
                }
                let prev_len = ov.slot_by_slug.len();
                ov.slot_by_slug.retain(|_, v| *v != *dense_slot);
                if ov.slot_by_slug.len() != prev_len {
                    ov.slug_deltas_gen += 1;
                    ov.slug_deltas_dirty = true;
                }
            }
            WalOp::UpdatePolicy {
                acl_ref,
                is_public_world,
                affected_slots,
                ..
            } => {
                let mut ov = self.overlay.write().unwrap();
                let is_policy_level =
                    *acl_ref != 0 || !*is_public_world || affected_slots.is_empty();
                if is_policy_level {
                    ov.acl_policy_public.insert(*acl_ref, *is_public_world);
                    ov.acl_policies_gen += 1;
                    ov.acl_policies_dirty = true;
                }
                let effective_public =
                    *is_public_world && ov.acl_policy_public.get(acl_ref).copied().unwrap_or(true);
                if !(*acl_ref == 0 && *is_public_world) {
                    let mut updated_slots = Vec::new();
                    for (&slot, p) in ov.pages_by_slot.iter_mut() {
                        if p.meta.acl_ref == *acl_ref {
                            if effective_public {
                                p.meta.flags |= FLAG_PUBLIC_WORLD;
                            } else {
                                p.meta.flags &= !FLAG_PUBLIC_WORLD;
                            }
                            updated_slots.push(slot);
                        }
                    }
                    for slot in updated_slots {
                        let wseq = ov.next_write_seq;
                        ov.next_write_seq += 1;
                        if let Some(p) = ov.pages_by_slot.get_mut(&slot) {
                            p.write_seq = wseq;
                        }
                        ov.policy_disk_updates
                            .insert(slot, (*acl_ref, effective_public));
                    }
                    for (cur_acl, cur_pub) in ov.policy_disk_updates.values_mut() {
                        if *cur_acl == *acl_ref {
                            *cur_pub = effective_public;
                        }
                    }
                }
                for &slot in affected_slots {
                    let wseq = ov.next_write_seq;
                    ov.next_write_seq += 1;
                    if let Some(p) = ov.pages_by_slot.get_mut(&slot) {
                        p.meta.acl_ref = *acl_ref;
                        if effective_public {
                            p.meta.flags |= FLAG_PUBLIC_WORLD;
                        } else {
                            p.meta.flags &= !FLAG_PUBLIC_WORLD;
                        }
                        p.write_seq = wseq;
                    }
                    ov.policy_disk_updates
                        .insert(slot, (*acl_ref, effective_public));
                }
            }
            _ => {}
        }
    }

    pub fn apply_policy_visibility_to_slots<I: IntoIterator<Item = u32>>(
        &self,
        acl_ref: u32,
        is_public_world: bool,
        slots: I,
    ) {
        let mut ov = self.overlay.write().unwrap();
        let effective_public =
            is_public_world && ov.acl_policy_public.get(&acl_ref).copied().unwrap_or(true);
        for slot in slots {
            let mut matched_overlay = false;
            if let Some(p) = ov.pages_by_slot.get_mut(&slot)
                && p.meta.acl_ref == acl_ref
            {
                if effective_public {
                    p.meta.flags |= FLAG_PUBLIC_WORLD;
                } else {
                    p.meta.flags &= !FLAG_PUBLIC_WORLD;
                }
                matched_overlay = true;
            }
            if matched_overlay {
                let wseq = ov.next_write_seq;
                ov.next_write_seq += 1;
                if let Some(p) = ov.pages_by_slot.get_mut(&slot) {
                    p.write_seq = wseq;
                }
                ov.policy_disk_updates
                    .insert(slot, (acl_ref, effective_public));
            } else if !ov.pages_by_slot.contains_key(&slot) {
                ov.policy_disk_updates
                    .insert(slot, (acl_ref, effective_public));
            }
        }
    }

    fn read_slot_record_with_handles(
        &self,
        pinned_handles: Option<&Arc<MetaGenerationHandles>>,
        dense_slot: u32,
    ) -> io::Result<Option<SlotRecord>> {
        {
            let ov = self.overlay.read().unwrap();
            if let Some(p) = ov.pages_by_slot.get(&dense_slot) {
                let mut page = p.clone();
                let acl_policy_public = ov.acl_policy_public.get(&page.meta.acl_ref).copied();
                if acl_policy_public == Some(false) {
                    page.meta.flags &= !FLAG_PUBLIC_WORLD;
                }
                return Ok(Some(SlotRecord::Overlay {
                    page,
                    acl_policy_public,
                }));
            }
        }
        let handles = match pinned_handles {
            Some(h) => Arc::clone(h),
            None => self.handles_arc(),
        };
        if dense_slot >= handles.disk_slot_count {
            let ov = self.overlay.read().unwrap();
            if let Some(p) = ov.pages_by_slot.get(&dense_slot) {
                let mut page = p.clone();
                let acl_policy_public = ov.acl_policy_public.get(&page.meta.acl_ref).copied();
                if acl_policy_public == Some(false) {
                    page.meta.flags &= !FLAG_PUBLIC_WORLD;
                }
                return Ok(Some(SlotRecord::Overlay {
                    page,
                    acl_policy_public,
                }));
            }
            return Ok(None);
        }
        let Some(f) = handles.meta_file.as_ref() else {
            let ov = self.overlay.read().unwrap();
            if let Some(p) = ov.pages_by_slot.get(&dense_slot) {
                let mut page = p.clone();
                let acl_policy_public = ov.acl_policy_public.get(&page.meta.acl_ref).copied();
                if acl_policy_public == Some(false) {
                    page.meta.flags &= !FLAG_PUBLIC_WORLD;
                }
                return Ok(Some(SlotRecord::Overlay {
                    page,
                    acl_policy_public,
                }));
            }
            return Ok(None);
        };
        let mut buf = [0_u8; FixedPageMeta::ENCODED_BYTES];
        let off = u64::from(dense_slot) * FixedPageMeta::ENCODED_BYTES as u64;
        f.read_exact_at(&mut buf, off)?;
        let mut fm = FixedPageMeta::decode(&buf);
        let ov = self.overlay.read().unwrap();
        if let Some(p) = ov.pages_by_slot.get(&dense_slot) {
            let mut page = p.clone();
            let acl_policy_public = ov.acl_policy_public.get(&page.meta.acl_ref).copied();
            if acl_policy_public == Some(false) {
                page.meta.flags &= !FLAG_PUBLIC_WORLD;
            }
            return Ok(Some(SlotRecord::Overlay {
                page,
                acl_policy_public,
            }));
        }
        if ov.purged_disk_slots.contains(&dense_slot) {
            fm.page_id = fm.page_id.max(u64::from(dense_slot) + 1);
            fm.flags = FLAG_PURGED | FLAG_DELETED;
            fm.body_offset = 0;
            fm.body_len = 0;
            fm.slug_offset = 0;
            return Ok(Some(SlotRecord::Disk {
                handles,
                meta: fm,
                acl_policy_public: None,
            }));
        }
        if fm.is_unallocated_gap() || (fm.flags & FLAG_PURGED) != 0 {
            return Ok(Some(SlotRecord::Disk {
                handles,
                meta: fm,
                acl_policy_public: None,
            }));
        }
        if let Some(&del_ts) = ov.deleted_disk_slots.get(&dense_slot) {
            fm.deleted_at_us = del_ts;
            fm.flags |= FLAG_DELETED;
        }
        if let Some(&(acl_ref, is_pub)) = ov.policy_disk_updates.get(&dense_slot) {
            fm.acl_ref = acl_ref;
            if is_pub {
                fm.flags |= FLAG_PUBLIC_WORLD;
            } else {
                fm.flags &= !FLAG_PUBLIC_WORLD;
            }
        }
        let acl_policy_public = ov.acl_policy_public.get(&fm.acl_ref).copied();
        if acl_policy_public == Some(false) {
            fm.flags &= !FLAG_PUBLIC_WORLD;
        }
        Ok(Some(SlotRecord::Disk {
            handles,
            meta: fm,
            acl_policy_public,
        }))
    }

    /// Reads 64-byte `FixedPageMeta` on demand via `FileExt::read_at` (applying overlay/snapshot).
    pub fn read_fixed_meta(&self, dense_slot: u32) -> io::Result<Option<FixedPageMeta>> {
        Ok(self.read_slot_record_with_handles(None, dense_slot)?.map(|rec| match rec {
            SlotRecord::Overlay { page, .. } => page.meta,
            SlotRecord::Disk { meta, .. } => meta,
        }))
    }

    fn read_disk_slug_from(h: &MetaGenerationHandles, slug_offset: u32) -> io::Result<String> {
        let Some(f) = h.slug_pool_file.as_ref() else {
            return Ok(String::new());
        };
        let mut len_b = [0_u8; 2];
        f.read_exact_at(&mut len_b, u64::from(slug_offset))?;
        let len = u16::from_le_bytes(len_b) as usize;
        let mut s_b = vec![0_u8; len];
        f.read_exact_at(&mut s_b, u64::from(slug_offset) + 2)?;
        Ok(String::from_utf8_lossy(&s_b).into_owned())
    }

    fn load_acl_policies_file(p: &Path) -> io::Result<HashMap<u32, bool>> {
        let Some(raw) = read_regular_optional_file(p)? else {
            return Ok(HashMap::new());
        };
        serde_json::from_slice(&raw).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {}: {e}", p.display()),
            )
        })
    }

    fn persist_acl_policies(&self, policies: &HashMap<u32, bool>) -> io::Result<()> {
        let name = active_meta_sidecar_names(&self.root)?.meta_acl_policies;
        let bytes = serde_json::to_vec(policies).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(&self.root, &name, &bytes)
    }

    fn load_authoritative_chunks_file(
        p: &Path,
    ) -> io::Result<HashMap<u32, Vec<AuthoritativeChunkRecord>>> {
        let Some(raw) = read_regular_optional_file(p)? else {
            return Ok(HashMap::new());
        };
        serde_json::from_slice(&raw).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {}: {e}", p.display()),
            )
        })
    }

    pub fn load_authoritative_chunks(
        root: &Path,
    ) -> io::Result<HashMap<u32, Vec<AuthoritativeChunkRecord>>> {
        let sidecars = active_meta_sidecar_names(root)?;
        Self::load_authoritative_chunks_file(&root.join(&sidecars.chunks_auth))
    }

    fn persist_authoritative_chunks(
        &self,
        chunks: &HashMap<u32, Vec<AuthoritativeChunkRecord>>,
    ) -> io::Result<()> {
        let name = active_meta_sidecar_names(&self.root)?.chunks_auth;
        let bytes = serde_json::to_vec(chunks).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(&self.root, &name, &bytes)
    }

    /// Verifies that a historical disk `slug_hash` hit for `dense_slot` still matches the slot's
    /// live canonical slug (and optional source) across in-memory renames and `checkpoint_flush`.
    fn disk_slug_candidate_matches_current(
        &self,
        handles: &Arc<MetaGenerationHandles>,
        dense_slot: u32,
        slug: &str,
        expected_source: Option<(Option<u16>, bool)>,
    ) -> io::Result<bool> {
        let source_ok = |sid: u16| match expected_source {
            None => true,
            Some((Some(expected), _)) => sid == expected,
            Some((None, is_default_src)) => is_default_src && sid == 0,
        };
        match self.read_slot_record_with_handles(Some(handles), dense_slot)? {
            Some(SlotRecord::Overlay { page, .. }) => {
                Ok(page.meta.is_live() && page.slug == slug && source_ok(page.meta.source_id))
            }
            Some(SlotRecord::Disk {
                handles: disk_handles,
                meta: fm,
                ..
            }) => {
                if !fm.is_live() || !source_ok(fm.source_id) {
                    return Ok(false);
                }
                Ok(Self::read_disk_slug_from(&disk_handles, fm.slug_offset)? == slug)
            }
            None => Ok(false),
        }
    }

    /// Resolves `(source_id, slug)` to `dense_slot` obeying the multi-source uniqueness invariant.
    pub fn lookup_slug_in_source(&self, source_id: &str, slug: &str) -> io::Result<Option<u32>> {
        let key = scoped_slug_key(source_id, slug);
        {
            let ov = self.overlay.read().unwrap();
            if let Some(&slot) = ov.slot_by_slug.get(&key) {
                return Ok(Some(slot));
            }
        }
        let expected_src_id = self.lookup_source_id(source_id);
        let allow_unclaimed_default_zero = (source_id.is_empty() || source_id == "default")
            && !self
                .overlay
                .read()
                .unwrap()
                .source_names
                .values()
                .any(|&id| id == 0);
        let handles = self.handles_arc();
        let cap = handles.hash_table_cap;
        if cap == 0 {
            return Ok(None);
        }
        let Some(hf) = handles.slug_hash_file.as_ref() else {
            return Ok(None);
        };
        let target_h = fnv1a_64(slug.as_bytes());
        let mask = cap - 1;
        let mut idx = target_h & mask;
        let mut slot_buf = [0_u8; 16];
        for _ in 0..cap {
            hf.read_exact_at(&mut slot_buf, idx * 16)?;
            let h = u64::from_le_bytes(slot_buf[0..8].try_into().unwrap());
            if h == 0 {
                return Ok(None);
            }
            if h == target_h {
                let dense_slot = u32::from_le_bytes(slot_buf[8..12].try_into().unwrap());
                let slug_off = u32::from_le_bytes(slot_buf[12..16].try_into().unwrap());
                if Self::read_disk_slug_from(&handles, slug_off)? == slug
                    && self.disk_slug_candidate_matches_current(
                        &handles,
                        dense_slot,
                        slug,
                        Some((expected_src_id, allow_unclaimed_default_zero)),
                    )?
                {
                    return Ok(Some(dense_slot));
                }
            }
            idx = (idx + 1) & mask;
        }
        Ok(None)
    }

    /// Resolves a slug to `dense_slot` via overlay or demand-paged `slug_hash.bin` probe
    /// (checks default source first, then falls back to an exact suffix match across sources).
    pub fn slug_and_source_for_slot(&self, dense_slot: u32) -> io::Result<Option<(String, String)>> {
        match self.read_slot_record_with_handles(None, dense_slot)? {
            Some(SlotRecord::Overlay { page, .. }) => {
                if (page.meta.flags & FLAG_PURGED) == 0 {
                    Ok(Some((page.source_name, page.slug)))
                } else {
                    Ok(None)
                }
            }
            Some(SlotRecord::Disk {
                handles, meta: fm, ..
            }) => {
                if (fm.page_id == 0 && fm.body_len == 0 && fm.flags == 0)
                    || (fm.flags & FLAG_PURGED) != 0
                {
                    return Ok(None);
                }
                let slug = Self::read_disk_slug_from(&handles, fm.slug_offset)?;
                let src = self
                    .overlay
                    .read()
                    .unwrap()
                    .source_names
                    .iter()
                    .find_map(|(name, &id)| (id == fm.source_id).then(|| name.clone()))
                    .unwrap_or_else(|| "default".to_string());
                Ok(Some((src, slug)))
            }
            None => Ok(None),
        }
    }

    pub fn lookup_slug(&self, slug: &str) -> io::Result<Option<u32>> {
        if let Some(slot) = self.lookup_slug_in_source("default", slug)? {
            return Ok(Some(slot));
        }
        let suffix = format!("\x1f{slug}");
        {
            let ov = self.overlay.read().unwrap();
            for (k, &slot) in &ov.slot_by_slug {
                if k.ends_with(&suffix) {
                    return Ok(Some(slot));
                }
            }
        }
        let handles = self.handles_arc();
        let cap = handles.hash_table_cap;
        if cap == 0 {
            return Ok(None);
        }
        let Some(hf) = handles.slug_hash_file.as_ref() else {
            return Ok(None);
        };
        let target_h = fnv1a_64(slug.as_bytes());
        let mask = cap - 1;
        let mut idx = target_h & mask;
        let mut slot_buf = [0_u8; 16];
        for _ in 0..cap {
            hf.read_exact_at(&mut slot_buf, idx * 16)?;
            let h = u64::from_le_bytes(slot_buf[0..8].try_into().unwrap());
            if h == 0 {
                return Ok(None);
            }
            if h == target_h {
                let dense_slot = u32::from_le_bytes(slot_buf[8..12].try_into().unwrap());
                let slug_off = u32::from_le_bytes(slot_buf[12..16].try_into().unwrap());
                if Self::read_disk_slug_from(&handles, slug_off)? == slug
                    && self.disk_slug_candidate_matches_current(&handles, dense_slot, slug, None)?
                {
                    return Ok(Some(dense_slot));
                }
            }
            idx = (idx + 1) & mask;
        }
        Ok(None)
    }

    /// Reads full page view obeying `ConsistentSnapshot.wal_tail_mask` (zero vector reads!).
    pub fn get_page_by_slot(
        &self,
        dense_slot: u32,
        snap: &ConsistentSnapshot,
    ) -> io::Result<Option<PageView>> {
        if snap.wal_tail_mask.is_deleted_or_purged(dense_slot) {
            return Ok(None);
        }
        let (fm, slug, title, body, captured_acl_pub) =
            match self.read_slot_record_with_handles(None, dense_slot)? {
                None => return Ok(None),
                Some(SlotRecord::Overlay {
                    page,
                    acl_policy_public,
                }) => {
                    if !page.meta.is_live() {
                        return Ok(None);
                    }
                    (page.meta, page.slug, page.title, page.body, acl_policy_public)
                }
                Some(SlotRecord::Disk {
                    handles,
                    meta: fm,
                    acl_policy_public,
                }) => {
                    if !fm.is_live() {
                        return Ok(None);
                    }
                    let slug = Self::read_disk_slug_from(&handles, fm.slug_offset)?;
                    let (title, body) = if fm.body_len > 0 {
                        if let Some(bf) = handles.bodies_file.as_ref() {
                            let blen = bf.metadata()?.len();
                            let bend = fm.body_offset.checked_add(u64::from(fm.body_len)).ok_or_else(
                                || {
                                    io::Error::new(
                                        io::ErrorKind::InvalidData,
                                        "body_offset overflow",
                                    )
                                },
                            )?;
                            if bend > blen || fm.body_len as usize > 128 * 1024 * 1024 {
                                return Err(io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    format!(
                                        "corrupt body span ({}+{}) exceeds bodies_file len {blen}",
                                        fm.body_offset, fm.body_len
                                    ),
                                ));
                            }
                            let mut raw = vec![0_u8; fm.body_len as usize];
                            bf.read_exact_at(&mut raw, fm.body_offset)?;
                            let decomp = if (fm.flags & FLAG_COMPRESSED) != 0 {
                                decompress_body_bounded(&raw, dense_slot)?
                            } else {
                                raw
                            };
                            if decomp.len() >= 2 {
                                let tlen = u16::from_le_bytes([decomp[0], decomp[1]]) as usize;
                                let tend = (2 + tlen).min(decomp.len());
                                let title = String::from_utf8_lossy(&decomp[2..tend]).into_owned();
                                let body = String::from_utf8_lossy(&decomp[tend..]).into_owned();
                                (title, body)
                            } else {
                                (String::new(), String::new())
                            }
                        } else {
                            (String::new(), String::new())
                        }
                    } else {
                        (String::new(), String::new())
                    };
                    (fm, slug, title, body, acl_policy_public)
                }
            };

        let (acl_ref, mut is_public) = snap
            .wal_tail_mask
            .resolve_policy_override(dense_slot, fm.acl_ref)
            .map(|(a, pub_w, _)| (a, pub_w))
            .unwrap_or((fm.acl_ref, fm.is_public_world()));
        if !snap.wal_tail_mask.acl_policy_overrides.contains_key(&acl_ref) {
            let demoted = if acl_ref == fm.acl_ref {
                captured_acl_pub == Some(false)
            } else {
                self.overlay
                    .read()
                    .unwrap()
                    .acl_policy_public
                    .get(&acl_ref)
                    == Some(&false)
            };
            if demoted {
                is_public = false;
            }
        }

        Ok(Some(PageView {
            dense_slot,
            page_id: fm.page_id,
            revision: fm.revision,
            slug,
            title,
            body,
            acl_ref,
            type_id: fm.type_id,
            source_id: fm.source_id,
            is_public_world: is_public,
            is_deleted: false,
            is_quarantined: fm.is_quarantined(),
            chunk_count: fm.chunk_count,
        }))
    }

    pub fn get_page_by_slug(
        &self,
        slug: &str,
        snap: &ConsistentSnapshot,
    ) -> io::Result<Option<PageView>> {
        let Some(slot) = self.lookup_slug(slug)? else {
            return Ok(None);
        };
        self.get_page_by_slot(slot, snap)
    }

    fn load_slug_deltas(path: &Path) -> io::Result<HashMap<String, u32>> {
        let mut out = HashMap::new();
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(out);
        };
        if raw.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated slug_deltas.bin header",
            ));
        }
        let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
        let mut pos = 4_usize;
        for _ in 0..count {
            if pos + 6 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated slug_deltas.bin entry header",
                ));
            }
            let slot = u32::from_le_bytes(raw[pos..pos + 4].try_into().unwrap());
            let slen = u16::from_le_bytes([raw[pos + 4], raw[pos + 5]]) as usize;
            pos += 6;
            if pos + slen > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated slug_deltas.bin slug bytes",
                ));
            }
            let s = std::str::from_utf8(&raw[pos..pos + slen]).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid UTF-8 in slug_deltas.bin: {e}"),
                )
            })?;
            out.insert(s.to_string(), slot);
            pos += slen;
        }
        if pos != raw.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "trailing garbage in slug_deltas.bin",
            ));
        }
        Ok(out)
    }

    fn persist_slug_deltas(&self, snapshot: &BTreeMap<String, u32>, sync_dir: bool) -> io::Result<()> {
        let name = active_meta_sidecar_names(&self.root)?.slug_deltas;
        let dst = self.root.join(&name);
        if snapshot.is_empty() {
            if remove_file_if_exists(&dst)? && sync_dir {
                sync_dir_path(&self.root)?;
            }
            return Ok(());
        }
        let mut buf = Vec::with_capacity(4 + snapshot.len() * 32);
        buf.extend_from_slice(&(snapshot.len() as u32).to_le_bytes());
        for (slug, &slot) in snapshot {
            let sb = slug.as_bytes();
            let slen = sb.len().min(u16::MAX as usize) as u16;
            buf.extend_from_slice(&slot.to_le_bytes());
            buf.extend_from_slice(&slen.to_le_bytes());
            buf.extend_from_slice(&sb[..slen as usize]);
        }
        write_atomic_file(&self.root, &name, &buf)?;
        if sync_dir {
            sync_dir_path(&self.root)?;
        }
        Ok(())
    }

    /// Physical zero-byte scrub of a purged slot across `meta_fixed.bin`, `slug_pool.bin`,
    /// `bodies.bin`, `slug_deltas.bin`, and in-memory overlay so ZERO bytes of purged text remain on disk!
    pub fn physical_purge_slot(&self, dense_slot: u32) -> io::Result<()> {
        let gen_guard = self.generation_lock.lock().unwrap();
        let _ = self.physical_purge_slot_locked(&gen_guard, dense_slot, false)?;
        Ok(())
    }

    fn compact_active_generation_locked(
        &self,
        _gen_guard: &std::sync::MutexGuard<'_, ()>,
        purge_slot: Option<u32>,
    ) -> io::Result<bool> {
        let prev_ptr = load_meta_gen_pointer(&self.root)?;
        let has_meta_gen = prev_ptr.is_some();
        let (meta_path, slug_pool_path, bodies_path) = active_meta_paths(&self.root)?;
        let old_slug_hash_path = active_slug_hash_path(&self.root)?;
        let Some(meta_raw) = read_regular_optional_file(&meta_path)? else {
            if has_meta_gen {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required meta_fixed referenced by meta_gen.json: {}",
                        meta_path.display()
                    ),
                ));
            }
            return Ok(false);
        };
        if !meta_raw.len().is_multiple_of(FixedPageMeta::ENCODED_BYTES) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt meta_fixed file {}: length {} not aligned to {} bytes",
                    meta_path.display(),
                    meta_raw.len(),
                    FixedPageMeta::ENCODED_BYTES
                ),
            ));
        }
        let n_slots = meta_raw.len() / FixedPageMeta::ENCODED_BYTES;
        let old_slug_f = match open_regular_optional_file(&slug_pool_path)? {
            Some(f) => Some(f),
            None if has_meta_gen => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required slug_pool referenced by meta_gen.json: {}",
                        slug_pool_path.display()
                    ),
                ));
            }
            None => None,
        };
        let old_body_f = match open_regular_optional_file(&bodies_path)? {
            Some(f) => Some(f),
            None if has_meta_gen => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required bodies referenced by meta_gen.json: {}",
                        bodies_path.display()
                    ),
                ));
            }
            None => None,
        };
        let old_slug_len = match old_slug_f.as_ref() {
            Some(sf) => sf.metadata()?.len(),
            None => 0,
        };
        let old_body_len_file = match old_body_f.as_ref() {
            Some(bf) => bf.metadata()?.len(),
            None => 0,
        };

        let mut new_meta = vec![0_u8; n_slots * FixedPageMeta::ENCODED_BYTES];
        let mut new_slugs: Vec<u8> = Vec::new();
        let mut new_bodies: Vec<u8> = Vec::new();
        let mut hash_entries: Vec<(u64, u32, u32)> = Vec::new();

        for slot in 0..n_slots {
            let off = slot * FixedPageMeta::ENCODED_BYTES;
            let mut fm = FixedPageMeta::decode(
                meta_raw[off..off + FixedPageMeta::ENCODED_BYTES]
                    .try_into()
                    .unwrap(),
            );
            let is_purged_target = purge_slot == Some(slot as u32);
            if is_purged_target || (fm.flags & FLAG_PURGED) != 0 || fm.is_unallocated_gap() {
                if is_purged_target {
                    fm.page_id = fm.page_id.max(u64::from(slot as u32) + 1);
                    fm.flags = FLAG_PURGED | FLAG_DELETED;
                    fm.body_offset = 0;
                    fm.body_len = 0;
                    fm.slug_offset = 0;
                }
                new_meta[off..off + FixedPageMeta::ENCODED_BYTES].copy_from_slice(&fm.encode());
                continue;
            }

            let sf = old_slug_f.as_ref().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("missing slug_pool file for surviving slot {slot}"),
                )
            })?;
            let mut len_b = [0_u8; 2];
            sf.read_exact_at(&mut len_b, u64::from(fm.slug_offset))?;
            let slen = u16::from_le_bytes(len_b) as usize;
            let slug_end = u64::from(fm.slug_offset)
                .checked_add(2 + slen as u64)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "slug_offset overflow"))?;
            if slug_end > old_slug_len {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!(
                        "corrupt slug span ({}+{}) exceeds slug_pool len {old_slug_len} for slot {slot}",
                        fm.slug_offset,
                        2 + slen
                    ),
                ));
            }
            let mut sbuf = vec![0_u8; 2 + slen];
            sf.read_exact_at(&mut sbuf, u64::from(fm.slug_offset))?;
            let new_slug_off = new_slugs.len() as u32;
            fm.slug_offset = new_slug_off;
            if fm.is_live() && slen > 0 {
                hash_entries.push((fnv1a_64(&sbuf[2..]), slot as u32, new_slug_off));
            }
            new_slugs.extend_from_slice(&sbuf);

            if fm.body_len > 0 {
                let bf = old_body_f.as_ref().ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "missing bodies file for surviving slot {slot} with body_len {}",
                            fm.body_len
                        ),
                    )
                })?;
                let bend = fm
                    .body_offset
                    .checked_add(u64::from(fm.body_len))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "body_offset overflow"))?;
                if bend > old_body_len_file || fm.body_len as usize > MAX_DECOMPRESSED_BODY_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "corrupt body span ({}+{}) exceeds bodies_file len {old_body_len_file} for slot {slot}",
                            fm.body_offset, fm.body_len
                        ),
                    ));
                }
                let mut bbuf = vec![0_u8; fm.body_len as usize];
                bf.read_exact_at(&mut bbuf, fm.body_offset)?;
                fm.body_offset = new_bodies.len() as u64;
                new_bodies.extend_from_slice(&bbuf);
            }
            new_meta[off..off + FixedPageMeta::ENCODED_BYTES].copy_from_slice(&fm.encode());
        }

        let next_gen = prev_ptr.as_ref().map(|p| p.generation).unwrap_or(0) + 1;
        let next_meta_name = format!("meta_fixed.gen{next_gen}.bin");
        let next_slug_name = format!("slug_pool.gen{next_gen}.bin");
        let next_bodies_name = format!("bodies.gen{next_gen}.bin");
        let build_slug_hash =
            path_exists_no_symlink(&old_slug_hash_path)? || !hash_entries.is_empty();
        let next_slug_hash_name = build_slug_hash.then(|| format!("slug_hash.gen{next_gen}.bin"));

        if old_slug_f.is_some() {
            write_atomic_file_synced(&self.root, &next_slug_name, &new_slugs)?;
        } else {
            write_atomic_file_synced(&self.root, &next_slug_name, &[])?;
        }
        if old_body_f.is_some() {
            write_atomic_file_synced(&self.root, &next_bodies_name, &new_bodies)?;
        } else {
            write_atomic_file_synced(&self.root, &next_bodies_name, &[])?;
        }
        write_atomic_file_synced(&self.root, &next_meta_name, &new_meta)?;
        if let Some(ref sh_name) = next_slug_hash_name {
            let hash_buf = build_slug_hash_bytes(&hash_entries);
            write_atomic_file_synced(&self.root, sh_name, &hash_buf)?;
        }

        let next_ptr = MetaGenPointer {
            generation: next_gen,
            meta_fixed: next_meta_name.clone(),
            slug_pool: next_slug_name.clone(),
            bodies: next_bodies_name.clone(),
            slug_hash: next_slug_hash_name.clone(),
            meta_dicts: prev_ptr.as_ref().and_then(|p| p.meta_dicts.clone()),
            slug_deltas: prev_ptr.as_ref().and_then(|p| p.slug_deltas.clone()),
            chunks_auth: prev_ptr.as_ref().and_then(|p| p.chunks_auth.clone()),
            meta_acl_policies: prev_ptr.as_ref().and_then(|p| p.meta_acl_policies.clone()),
        };
        let ptr_json =
            serde_json::to_vec(&next_ptr).map_err(|e| io::Error::other(e.to_string()))?;
        write_atomic_file_synced(&self.root, "meta_gen.json", &ptr_json)?;

        let new_meta_path = self.root.join(&next_meta_name);
        let new_slug_path = self.root.join(&next_slug_name);
        let new_bodies_path = self.root.join(&next_bodies_name);
        let (new_slug_hash_file, new_hash_cap, new_slug_hash_path_opt) =
            if let Some(ref sh_name) = next_slug_hash_name {
                let p = self.root.join(sh_name);
                let hf = open_regular_required_file(&p)?;
                let cap = hf.metadata()?.len() / 16;
                (Some(Arc::new(hf)), cap, Some(p))
            } else {
                (None, 0, None)
            };
        let next_handles = Arc::new(MetaGenerationHandles {
            meta_file: Some(Arc::new(open_regular_required_file(&new_meta_path)?)),
            slug_hash_file: new_slug_hash_file,
            slug_pool_file: Some(Arc::new(open_regular_required_file(&new_slug_path)?)),
            bodies_file: Some(Arc::new(open_regular_required_file(&new_bodies_path)?)),
            disk_slot_count: n_slots as u32,
            hash_table_cap: new_hash_cap,
        });
        *self.handles.write().unwrap() = next_handles;

        drop(old_slug_f);
        drop(old_body_f);
        if meta_path != new_meta_path {
            let _ = remove_file_if_exists(&meta_path);
        }
        if slug_pool_path != new_slug_path {
            let _ = remove_file_if_exists(&slug_pool_path);
        }
        if bodies_path != new_bodies_path {
            let _ = remove_file_if_exists(&bodies_path);
        }
        if let Some(ref new_sh_p) = new_slug_hash_path_opt
            && old_slug_hash_path != *new_sh_p
        {
            let _ = remove_file_if_exists(&old_slug_hash_path);
        }
        sync_dir_path(&self.root)?;
        Ok(true)
    }

    fn physical_purge_slot_locked(
        &self,
        gen_guard: &std::sync::MutexGuard<'_, ()>,
        dense_slot: u32,
        only_if_still_purged: bool,
    ) -> io::Result<bool> {
        let sidecars = active_meta_sidecar_names(&self.root)?;
        let slug_deltas_on_disk = path_exists_no_symlink(&self.root.join(&sidecars.slug_deltas))?;
        let chunks_auth_on_disk = path_exists_no_symlink(&self.root.join(&sidecars.chunks_auth))?;
        let (slug_snap, removed_chunks, reused_overlay_state) = {
            let mut ov = self.overlay.write().unwrap();
            if only_if_still_purged && !ov.purged_disk_slots.contains(&dense_slot) {
                let in_overlay = ov.pages_by_slot.contains_key(&dense_slot);
                let s_snap = if slug_deltas_on_disk || ov.slug_deltas_dirty {
                    Some((
                        ov.slug_deltas_gen,
                        ov.slot_by_slug
                            .iter()
                            .map(|(k, &v)| (k.clone(), v))
                            .collect(),
                    ))
                } else {
                    None
                };
                (s_snap, false, Some(in_overlay))
            } else {
                if let Some(p) = ov.pages_by_slot.remove(&dense_slot) {
                    ov.origin_index
                        .remove(&normalize_origin_path(&p.source_name, &p.slug));
                }
                ov.deleted_disk_slots.remove(&dense_slot);
                ov.purged_disk_slots.insert(dense_slot);
                ov.policy_disk_updates.remove(&dense_slot);
                let removed_chunks = ov.authoritative_chunks.remove(&dense_slot).is_some();
                if removed_chunks {
                    ov.chunks_gen += 1;
                    ov.chunks_dirty = true;
                }
                let before = ov.slot_by_slug.len();
                ov.slot_by_slug.retain(|_, v| *v != dense_slot);
                let s_snap = if ov.slot_by_slug.len() != before || slug_deltas_on_disk {
                    ov.slug_deltas_gen += 1;
                    ov.slug_deltas_dirty = true;
                    Some((
                        ov.slug_deltas_gen,
                        ov.slot_by_slug
                            .iter()
                            .map(|(k, &v)| (k.clone(), v))
                            .collect(),
                    ))
                } else {
                    None
                };
                (s_snap, removed_chunks, None)
            }
        };
        if let Some(reused_in_overlay) = reused_overlay_state {
            // The slot was concurrently reused before this purge ran. Preserve the replacement
            // page's overlay/tags/chunks completely while still removing the purged page's old
            // on-disk slug delta and extents via atomic generation compaction.
            if let Some((snap_gen, ss)) = slug_snap {
                self.persist_slug_deltas(&ss, true)?;
                let mut ov = self.overlay.write().unwrap();
                ov.slug_deltas_persisted_gen = ov.slug_deltas_persisted_gen.max(snap_gen);
                ov.slug_deltas_dirty = ov.slug_deltas_gen != ov.slug_deltas_persisted_gen;
            }
            if reused_in_overlay {
                if dense_slot < self.handles_arc().disk_slot_count {
                    return self.compact_active_generation_locked(gen_guard, Some(dense_slot));
                }
                return Ok(false);
            }
            return self.compact_active_generation_locked(gen_guard, None);
        }
        if let Some((snap_gen, ss)) = slug_snap {
            self.persist_slug_deltas(&ss, true)?;
            let mut ov = self.overlay.write().unwrap();
            ov.slug_deltas_persisted_gen = ov.slug_deltas_persisted_gen.max(snap_gen);
            ov.slug_deltas_dirty = ov.slug_deltas_gen != ov.slug_deltas_persisted_gen;
        }
        let (meta_path, slug_pool_path, bodies_path) = active_meta_paths(&self.root)?;
        let cur_handles = self.handles_arc();
        let disk_count = cur_handles.disk_slot_count;
        if dense_slot >= disk_count {
            // Persist explicit zero-payload purge tombstone and ensure required companion files exist
            // so reopen never fails when purging an uncheckpointed page on a fresh store!
            let tombstone = FixedPageMeta {
                page_id: u64::from(dense_slot) + 1,
                flags: FLAG_PURGED | FLAG_DELETED,
                ..Default::default()
            };
            let mf = open_regular_rw_nofollow(&meta_path, true)?;
            mf.write_all_at(
                &tombstone.encode(),
                u64::from(dense_slot) * FixedPageMeta::ENCODED_BYTES as u64,
            )?;
            gbrain_wal::fs::sync_file_strict(&mf)?;
            if !path_exists_no_symlink(&slug_pool_path)? {
                let sf = open_regular_rw_nofollow(&slug_pool_path, true)?;
                gbrain_wal::fs::sync_file_strict(&sf)?;
            }
            if !path_exists_no_symlink(&bodies_path)? {
                let bf = open_regular_rw_nofollow(&bodies_path, true)?;
                gbrain_wal::fs::sync_file_strict(&bf)?;
            }
            sync_dir_path(&self.root)?;
            let slug_pool_file = match cur_handles.slug_pool_file.clone() {
                Some(f) => Some(f),
                None => Some(Arc::new(open_regular_required_file(&slug_pool_path)?)),
            };
            let bodies_file = match cur_handles.bodies_file.clone() {
                Some(f) => Some(f),
                None => Some(Arc::new(open_regular_required_file(&bodies_path)?)),
            };
            let next_handles = Arc::new(MetaGenerationHandles {
                meta_file: Some(Arc::new(open_regular_required_file(&meta_path)?)),
                slug_hash_file: cur_handles.slug_hash_file.clone(),
                slug_pool_file,
                bodies_file,
                disk_slot_count: disk_count.max(dense_slot + 1),
                hash_table_cap: cur_handles.hash_table_cap,
            });
            *self.handles.write().unwrap() = next_handles;
            self.overlay.write().unwrap().purged_disk_slots.remove(&dense_slot);
            crate::roaring_idx::DemandRoaringIndex::purge_slot_from_authoritative_tags(
                &self.root,
                dense_slot,
            )?;
            let chunks_snap = {
                let ov = self.overlay.read().unwrap();
                if ov.authoritative_chunks.is_empty() && !chunks_auth_on_disk && !removed_chunks {
                    None
                } else {
                    Some((ov.chunks_gen, ov.authoritative_chunks.clone()))
                }
            };
            if let Some((snap_gen, cmap)) = chunks_snap {
                self.persist_authoritative_chunks(&cmap)?;
                let mut ov = self.overlay.write().unwrap();
                ov.chunks_persisted_gen = ov.chunks_persisted_gen.max(snap_gen);
                ov.chunks_dirty = ov.chunks_gen != ov.chunks_persisted_gen;
            }
            return Ok(false);
        }
        let disk_fm_opt = if let Some(ref mf_ro) = cur_handles.meta_file {
            let mut raw = [0_u8; FixedPageMeta::ENCODED_BYTES];
            mf_ro.read_exact_at(
                &mut raw,
                u64::from(dense_slot) * FixedPageMeta::ENCODED_BYTES as u64,
            )?;
            Some(FixedPageMeta::decode(&raw))
        } else {
            None
        };
        if let Some(mut fm) = disk_fm_opt {
            // Only scrub on-disk body/slug bytes when this slot actually owned a live/deleted disk record.
            // An uncheckpointed slot gap (all-zero FixedPageMeta) or an already-purged tombstone has
            // slug_offset == 0, which points to slot 0's slug — scrubbing it would corrupt slot 0!
            let slot_has_disk_payload =
                (fm.flags & FLAG_PURGED) == 0 && (fm.page_id != 0 || fm.body_len != 0);
            let old_body_offset = fm.body_offset;
            let old_body_len = fm.body_len;
            let old_slug_offset = fm.slug_offset;
            // Validate body span BEFORE mutating meta_fixed.bin or allocating zero buffers so
            // corrupt on-disk body_len values fail closed without OOM or past-EOF writes.
            if slot_has_disk_payload && old_body_len > 0 && path_exists_no_symlink(&bodies_path)? {
                let bf_check = open_regular_required_file(&bodies_path)?;
                let blen = bf_check.metadata()?.len();
                let bend = old_body_offset
                    .checked_add(u64::from(old_body_len))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "purge body_offset overflow"))?;
                if bend > blen || old_body_len as usize > MAX_DECOMPRESSED_BODY_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "corrupt purge body span ({old_body_offset}+{old_body_len}) exceeds bodies_file len {blen}"
                        ),
                    ));
                }
            }
            // 1. Persist and fsync the zero-offset purge tombstone in meta_fixed.bin FIRST so
            //    a crash or concurrent --readonly reader NEVER observes a live FixedPageMeta
            //    pointing at zeroed LZ4 body bytes or zeroed slug bytes.
            fm.page_id = fm.page_id.max(u64::from(dense_slot) + 1);
            fm.flags = FLAG_PURGED | FLAG_DELETED;
            fm.body_offset = 0;
            fm.body_len = 0;
            fm.slug_offset = 0;
            let mf = open_regular_rw_nofollow(&meta_path, false)?;
            mf.write_all_at(
                &fm.encode(),
                u64::from(dense_slot) * FixedPageMeta::ENCODED_BYTES as u64,
            )?;
            gbrain_wal::fs::sync_file_strict(&mf)?;
            // 2. Overwrite body bytes with zeros on disk
            if slot_has_disk_payload && old_body_len > 0 && path_exists_no_symlink(&bodies_path)? {
                let bf = open_regular_rw_nofollow(&bodies_path, false)?;
                let blen = bf.metadata()?.len();
                let bend = old_body_offset
                    .checked_add(u64::from(old_body_len))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "purge body_offset overflow"))?;
                if bend > blen || old_body_len as usize > MAX_DECOMPRESSED_BODY_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "corrupt purge body span ({old_body_offset}+{old_body_len}) exceeds bodies_file len {blen}"
                        ),
                    ));
                }
                let zeros = vec![0_u8; old_body_len as usize];
                bf.write_all_at(&zeros, old_body_offset)?;
                gbrain_wal::fs::sync_file_strict(&bf)?;
            }
            // 3. Overwrite slug bytes with zeros on disk
            if slot_has_disk_payload && path_exists_no_symlink(&slug_pool_path)? {
                let sf = open_regular_rw_nofollow(&slug_pool_path, false)?;
                let slen_file = sf.metadata()?.len();
                let mut len_b = [0_u8; 2];
                if sf.read_exact_at(&mut len_b, u64::from(old_slug_offset)).is_ok() {
                    let slen = u16::from_le_bytes(len_b) as usize;
                    let send = u64::from(old_slug_offset).saturating_add(2 + slen as u64);
                    if send <= slen_file {
                        let zeros = vec![0_u8; 2 + slen];
                        sf.write_all_at(&zeros, u64::from(old_slug_offset))?;
                        gbrain_wal::fs::sync_file_strict(&sf)?;
                    }
                }
            }
        }

        // 4. Rewrite bodies.bin, slug_pool.bin, and meta_fixed.bin atomically from ONLY surviving
        //    non-purged slots so earlier checkpointed edits/extents of the purged slot can NEVER
        //    linger on disk or leak into backups.
        let compacted = self.compact_active_generation_locked(gen_guard, Some(dense_slot))?;
        if compacted {
            self.overlay.write().unwrap().purged_disk_slots.remove(&dense_slot);
        }

        crate::roaring_idx::DemandRoaringIndex::purge_slot_from_authoritative_tags(
            &self.root,
            dense_slot,
        )?;
        // 5. Rewrite chunks_auth.json from current overlay state (purged slot was already removed
        //    at entry under overlay write lock, so any concurrent PutPage reusing dense_slot during
        //    compaction keeps its newly inserted authoritative chunks intact!).
        let chunks_snap = {
            let ov = self.overlay.read().unwrap();
            if ov.authoritative_chunks.is_empty() && !chunks_auth_on_disk && !removed_chunks {
                None
            } else {
                Some((ov.chunks_gen, ov.authoritative_chunks.clone()))
            }
        };
        if let Some((c_gen, cmap)) = chunks_snap {
            self.persist_authoritative_chunks(&cmap)?;
            let mut ov = self.overlay.write().unwrap();
            ov.chunks_persisted_gen = ov.chunks_persisted_gen.max(c_gen);
            ov.chunks_dirty = ov.chunks_gen != ov.chunks_persisted_gen;
        }
        Ok(compacted)
    }

    /// Flushes overlay pages, slug deltas, disk deletions, disk purges, and disk policy updates atomically.
    pub fn checkpoint_flush(&self, _fs: &dyn DurableFs) -> io::Result<u64> {
        let gen_guard = self.generation_lock.lock().unwrap();
        let (
            ov_snapshot,
            del_snapshot,
            pol_snapshot,
            purged_snapshot,
            purge_compaction_target_gen,
            purge_compacted_gen,
            slug_snap_opt,
            dicts_snap_opt,
            chunks_snap_opt,
            acl_policies_snap_opt,
            acl_policies_full,
        ) = {
            let ov = self.overlay.read().unwrap();
            if ov.pages_by_slot.is_empty()
                && ov.deleted_disk_slots.is_empty()
                && ov.purged_disk_slots.is_empty()
                && ov.purge_compaction_gen == ov.purge_compacted_gen
                && ov.policy_disk_updates.is_empty()
                && !ov.slug_deltas_dirty
                && !ov.dicts_dirty
                && !ov.chunks_dirty
                && !ov.acl_policies_dirty
            {
                return Ok(u64::from(self.handles_arc().disk_slot_count));
            }
            let pages: BTreeMap<u32, OverlayPage> = ov
                .pages_by_slot
                .iter()
                .map(|(&k, v)| (k, v.clone()))
                .collect();
            let dels: Vec<(u32, i64)> = ov.deleted_disk_slots.iter().map(|(&k, &v)| (k, v)).collect();
            let pols: Vec<(u32, (u32, bool))> =
                ov.policy_disk_updates.iter().map(|(&k, &v)| (k, v)).collect();
            let mut purged: Vec<u32> = ov.purged_disk_slots.iter().copied().collect();
            purged.sort_unstable();
            let slug_opt = if ov.slug_deltas_dirty || ov.slug_deltas_gen != ov.slug_deltas_persisted_gen {
                Some((
                    ov.slug_deltas_gen,
                    ov.slot_by_slug
                        .iter()
                        .map(|(k, &v)| (k.clone(), v))
                        .collect::<BTreeMap<String, u32>>(),
                ))
            } else {
                None
            };
            let dicts_opt = if ov.dicts_dirty || ov.dicts_gen != ov.dicts_persisted_gen {
                Some((ov.dicts_gen, ov.type_names.clone(), ov.source_names.clone()))
            } else {
                None
            };
            let chunks_opt = if ov.chunks_dirty || ov.chunks_gen != ov.chunks_persisted_gen {
                Some((ov.chunks_gen, ov.authoritative_chunks.clone()))
            } else {
                None
            };
            let acl_pol_opt =
                if ov.acl_policies_dirty || ov.acl_policies_gen != ov.acl_policies_persisted_gen {
                    Some((ov.acl_policies_gen, ov.acl_policy_public.clone()))
                } else {
                    None
                };
            let acl_pol_full = ov.acl_policy_public.clone();
            (
                pages,
                dels,
                pols,
                purged,
                ov.purge_compaction_gen,
                ov.purge_compacted_gen,
                slug_opt,
                dicts_opt,
                chunks_opt,
                acl_pol_opt,
                acl_pol_full,
            )
        };

        // Append newly updated bodies & slugs and patch fixed_meta in-place (zero full-corpus rewrite!)
        ensure_dir_0700(&self.root)?;
        let (meta_path, slug_pool_path, bodies_path) = active_meta_paths(&self.root)?;
        let mf = open_regular_rw_nofollow(&meta_path, true)?;
        let sp = open_regular_rw_nofollow(&slug_pool_path, true)?;
        let bf = open_regular_rw_nofollow(&bodies_path, true)?;

        let mut slug_end = sp.metadata()?.len() as u32;
        let mut body_end = bf.metadata()?.len();
        let cur_handles = self.handles_arc();
        let mut max_slot = cur_handles.disk_slot_count;

        for (&slot, p) in &ov_snapshot {
            let sb = p.slug.as_bytes();
            let slen = sb.len().min(u16::MAX as usize) as u16;
            let mut srec = Vec::with_capacity(2 + slen as usize);
            srec.extend_from_slice(&slen.to_le_bytes());
            srec.extend_from_slice(&sb[..slen as usize]);
            sp.write_all_at(&srec, u64::from(slug_end))?;
            let slug_off = slug_end;
            slug_end = slug_end.saturating_add(srec.len() as u32);

            let tb = p.title.as_bytes();
            let tlen = tb.len().min(u16::MAX as usize) as u16;
            let mut raw = Vec::with_capacity(2 + tlen as usize + p.body.len());
            raw.extend_from_slice(&tlen.to_le_bytes());
            raw.extend_from_slice(&tb[..tlen as usize]);
            raw.extend_from_slice(p.body.as_bytes());
            let comp = lz4_flex::compress_prepend_size(&raw);
            bf.write_all_at(&comp, body_end)?;
            let body_off = body_end;
            body_end += comp.len() as u64;

            let mut fm = p.meta;
            if acl_policies_full.get(&fm.acl_ref) == Some(&false) {
                fm.flags &= !FLAG_PUBLIC_WORLD;
            }
            fm.slug_offset = slug_off;
            fm.body_offset = body_off;
            fm.body_len = comp.len() as u32;
            fm.flags |= FLAG_COMPRESSED;
            mf.write_all_at(
                &fm.encode(),
                u64::from(slot) * FixedPageMeta::ENCODED_BYTES as u64,
            )?;
            max_slot = max_slot.max(slot + 1);
        }

        // Patch existing disk FixedPageMeta entries for deleted slots and policy updates in place
        let mf_len = mf.metadata()?.len();
        let mut raw_fm = [0_u8; FixedPageMeta::ENCODED_BYTES];
        for &(slot, del_ts) in &del_snapshot {
            if slot < max_slot && !ov_snapshot.contains_key(&slot) {
                let off = u64::from(slot) * FixedPageMeta::ENCODED_BYTES as u64;
                if off + FixedPageMeta::ENCODED_BYTES as u64 <= mf_len {
                    mf.read_exact_at(&mut raw_fm, off)?;
                    let mut fm = FixedPageMeta::decode(&raw_fm);
                    if fm.is_unallocated_gap() || (fm.flags & FLAG_PURGED) != 0 {
                        continue;
                    }
                    fm.deleted_at_us = del_ts;
                    fm.flags |= FLAG_DELETED;
                    mf.write_all_at(&fm.encode(), off)?;
                }
            }
        }
        for &(slot, (acl_ref, is_pub)) in &pol_snapshot {
            if slot < max_slot && !ov_snapshot.contains_key(&slot) {
                let off = u64::from(slot) * FixedPageMeta::ENCODED_BYTES as u64;
                if off + FixedPageMeta::ENCODED_BYTES as u64 <= mf_len {
                    mf.read_exact_at(&mut raw_fm, off)?;
                    let mut fm = FixedPageMeta::decode(&raw_fm);
                    if fm.is_unallocated_gap() || (fm.flags & FLAG_PURGED) != 0 {
                        continue;
                    }
                    fm.acl_ref = acl_ref;
                    let eff_pub = is_pub && acl_policies_full.get(&acl_ref).copied().unwrap_or(true);
                    if eff_pub {
                        fm.flags |= FLAG_PUBLIC_WORLD;
                    } else {
                        fm.flags &= !FLAG_PUBLIC_WORLD;
                    }
                    mf.write_all_at(&fm.encode(), off)?;
                }
            }
        }
        if let Some((_, ref changed_policies)) = acl_policies_snap_opt
            && changed_policies.values().any(|&is_pub| !is_pub)
        {
            let disk_slots_on_file = (mf_len / FixedPageMeta::ENCODED_BYTES as u64) as u32;
            for slot in 0..disk_slots_on_file {
                let off = u64::from(slot) * FixedPageMeta::ENCODED_BYTES as u64;
                mf.read_exact_at(&mut raw_fm, off)?;
                let mut fm = FixedPageMeta::decode(&raw_fm);
                if (fm.flags & FLAG_PUBLIC_WORLD) != 0
                    && changed_policies.get(&fm.acl_ref) == Some(&false)
                {
                    fm.flags &= !FLAG_PUBLIC_WORLD;
                    mf.write_all_at(&fm.encode(), off)?;
                }
            }
        }

        gbrain_wal::fs::sync_file_strict(&sp)?;
        gbrain_wal::fs::sync_file_strict(&bf)?;
        gbrain_wal::fs::sync_file_strict(&mf)?;
        sync_dir_path(&self.root)?;

        if let Some((_, ref type_names, ref source_names)) = dicts_snap_opt {
            let dicts_name = active_meta_sidecar_names(&self.root)?.meta_dicts;
            let dict_json = serde_json::to_vec(&(type_names, source_names))
                .map_err(|e| io::Error::other(e.to_string()))?;
            write_atomic_file_synced(&self.root, &dicts_name, &dict_json)?;
        }

        if let Some((_, ref ss)) = slug_snap_opt {
            self.persist_slug_deltas(ss, true)?;
        }
        if let Some((_, ref cmap)) = chunks_snap_opt {
            self.persist_authoritative_chunks(cmap)?;
        }
        if let Some((_, ref acl_map)) = acl_policies_snap_opt {
            self.persist_acl_policies(acl_map)?;
        }

        let new_mf = Arc::new(open_regular_required_file(&meta_path)?);
        let new_sp = Arc::new(open_regular_required_file(&slug_pool_path)?);
        let new_bf = Arc::new(open_regular_required_file(&bodies_path)?);
        let next_handles = Arc::new(MetaGenerationHandles {
            meta_file: Some(new_mf),
            slug_hash_file: cur_handles.slug_hash_file.clone(),
            slug_pool_file: Some(new_sp),
            bodies_file: Some(new_bf),
            disk_slot_count: max_slot,
            hash_table_cap: cur_handles.hash_table_cap,
        });
        *self.handles.write().unwrap() = next_handles;
        {
            let mut ov = self.overlay.write().unwrap();
            for (&slot, flushed_p) in &ov_snapshot {
                if ov
                    .pages_by_slot
                    .get(&slot)
                    .is_some_and(|cur| cur.write_seq == flushed_p.write_seq)
                {
                    ov.pages_by_slot.remove(&slot);
                }
            }
            for &(slot, del_ts) in &del_snapshot {
                if ov.deleted_disk_slots.get(&slot) == Some(&del_ts) {
                    ov.deleted_disk_slots.remove(&slot);
                }
            }
            for &(slot, pol) in &pol_snapshot {
                if ov.policy_disk_updates.get(&slot) == Some(&pol) {
                    ov.policy_disk_updates.remove(&slot);
                }
            }
            if let Some((slug_gen, _)) = slug_snap_opt {
                ov.slug_deltas_persisted_gen = ov.slug_deltas_persisted_gen.max(slug_gen);
                ov.slug_deltas_dirty = ov.slug_deltas_gen != ov.slug_deltas_persisted_gen;
            }
            if let Some((d_gen, _, _)) = dicts_snap_opt {
                ov.dicts_persisted_gen = ov.dicts_persisted_gen.max(d_gen);
                ov.dicts_dirty = ov.dicts_gen != ov.dicts_persisted_gen;
            }
            if let Some((c_gen, _)) = chunks_snap_opt {
                ov.chunks_persisted_gen = ov.chunks_persisted_gen.max(c_gen);
                ov.chunks_dirty = ov.chunks_gen != ov.chunks_persisted_gen;
            }
            if let Some((a_gen, _)) = acl_policies_snap_opt {
                ov.acl_policies_persisted_gen = ov.acl_policies_persisted_gen.max(a_gen);
                ov.acl_policies_dirty = ov.acl_policies_gen != ov.acl_policies_persisted_gen;
            }
        }
        // Hold generation_lock continuously across all pending physical purges and extent
        // compaction so no concurrent checkpoint or purge can interleave, concurrent slot reuse
        // never loses its replacement page, and purged disk extents are always physically removed.
        let mut compacted_generation = false;
        for slot in purged_snapshot {
            if self.physical_purge_slot_locked(&gen_guard, slot, true)? {
                compacted_generation = true;
            }
        }
        if purge_compaction_target_gen > purge_compacted_gen {
            if !compacted_generation {
                let _ = self.compact_active_generation_locked(&gen_guard, None)?;
            }
            let mut ov = self.overlay.write().unwrap();
            ov.purge_compacted_gen = ov.purge_compacted_gen.max(purge_compaction_target_gen);
        }
        drop(gen_guard);
        Ok(u64::from(self.handles_arc().disk_slot_count.max(max_slot)))
    }

    /// Scans on-disk `meta_fixed.bin` to report exact `(live_pages, deleted_pages, purged_pages, purged_slots)`.
    pub fn count_page_states(&self) -> io::Result<(u64, u64, u64, Vec<u32>)> {
        Self::count_page_states_at(&self.root)
    }

    pub fn count_page_states_at(root: &Path) -> io::Result<(u64, u64, u64, Vec<u32>)> {
        let has_meta_gen = load_meta_gen_pointer(root)?.is_some();
        let (meta_path, _, _) = active_meta_paths(root)?;
        let Some(raw) = read_regular_optional_file(&meta_path)? else {
            if has_meta_gen {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required meta_fixed referenced by meta_gen.json: {}",
                        meta_path.display()
                    ),
                ));
            }
            return Ok((0, 0, 0, Vec::new()));
        };
        if !raw.len().is_multiple_of(FixedPageMeta::ENCODED_BYTES) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt meta_fixed file {}: length {} not aligned to {} bytes",
                    meta_path.display(),
                    raw.len(),
                    FixedPageMeta::ENCODED_BYTES
                ),
            ));
        }
        let n = raw.len() / FixedPageMeta::ENCODED_BYTES;
        let mut live = 0_u64;
        let mut deleted = 0_u64;
        let mut purged = 0_u64;
        let mut purged_slots = Vec::new();
        for slot in 0..n {
            let off = slot * FixedPageMeta::ENCODED_BYTES;
            let fm = FixedPageMeta::decode(raw[off..off + FixedPageMeta::ENCODED_BYTES].try_into().unwrap());
            if fm.page_id == 0 && fm.body_len == 0 && fm.flags == 0 {
                continue;
            }
            if (fm.flags & FLAG_PURGED) != 0 {
                purged += 1;
                purged_slots.push(slot as u32);
            } else if !fm.is_live() {
                deleted += 1;
            } else {
                live += 1;
            }
        }
        Ok((live, deleted, purged, purged_slots))
    }

    /// Reads all authoritative pages from disk (`meta_fixed.bin`, `slug_pool.bin`, `bodies.bin`)
    /// and rebuilds the disposable `slug_hash.bin` index from scratch!
    /// Calls `visitor(dense_slot, fm, slug, title, body)` for every non-unused slot.
    pub fn rebuild_slug_hash_and_scan_authoritative<F>(
        root: &Path,
        mut visitor: F,
    ) -> io::Result<(u32, HashSet<u32>)>
    where
        F: FnMut(u32, FixedPageMeta, String, String, String),
    {
        use std::collections::HashSet;
        let has_meta_gen = load_meta_gen_pointer(root)?.is_some();
        let (meta_path, slug_pool_path, bodies_path) = active_meta_paths(root)?;
        let Some(meta_raw) = read_regular_optional_file(&meta_path)? else {
            if has_meta_gen {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required meta_fixed referenced by meta_gen.json: {}",
                        meta_path.display()
                    ),
                ));
            }
            return Ok((0, HashSet::new()));
        };
        if !meta_raw.len().is_multiple_of(FixedPageMeta::ENCODED_BYTES) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt meta_fixed file {}: length {} not aligned to {} bytes",
                    meta_path.display(),
                    meta_raw.len(),
                    FixedPageMeta::ENCODED_BYTES
                ),
            ));
        }
        let num_slots = (meta_raw.len() / FixedPageMeta::ENCODED_BYTES) as u32;
        let slug_file = match open_regular_optional_file(&slug_pool_path)? {
            Some(f) => Some(f),
            None if has_meta_gen => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required slug_pool referenced by meta_gen.json: {}",
                        slug_pool_path.display()
                    ),
                ));
            }
            None => None,
        };
        let bodies_file = match open_regular_optional_file(&bodies_path)? {
            Some(f) => Some(f),
            None if has_meta_gen => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "missing required bodies referenced by meta_gen.json: {}",
                        bodies_path.display()
                    ),
                ));
            }
            None => None,
        };
        let slug_file_len = match slug_file.as_ref() {
            Some(sf) => sf.metadata()?.len(),
            None => 0,
        };
        let bodies_file_len = match bodies_file.as_ref() {
            Some(bf) => bf.metadata()?.len(),
            None => 0,
        };

        let cap = ((num_slots as u64).max(16) * 2).next_power_of_two();
        let mut hash_buf = vec![0_u8; (cap as usize) * 16];
        let mask = (cap - 1) as usize;
        let mut purged_slots = HashSet::new();

        for slot in 0..num_slots {
            let off = (slot as usize) * FixedPageMeta::ENCODED_BYTES;
            let fm = FixedPageMeta::decode(
                meta_raw[off..off + FixedPageMeta::ENCODED_BYTES].try_into().unwrap(),
            );
            if fm.is_unallocated_gap() {
                continue;
            }
            if (fm.flags & FLAG_PURGED) != 0 {
                purged_slots.insert(slot);
                continue;
            }
            let sf = slug_file.as_ref().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("missing slug_pool file during rebuild for slot {slot}"),
                )
            })?;
            let mut lb = [0_u8; 2];
            sf.read_exact_at(&mut lb, u64::from(fm.slug_offset))?;
            let slen = u16::from_le_bytes(lb) as usize;
            let slug_end = u64::from(fm.slug_offset)
                .checked_add(2 + slen as u64)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "rebuild slug_offset overflow"))?;
            if slug_end > slug_file_len {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!("corrupt slug span during rebuild for slot {slot}"),
                ));
            }
            let mut sb = vec![0_u8; slen];
            sf.read_exact_at(&mut sb, u64::from(fm.slug_offset) + 2)?;
            let slug = String::from_utf8_lossy(&sb).into_owned();

            if !slug.is_empty() && fm.is_live() {
                let h = fnv1a_64(slug.as_bytes());
                let mut idx = (h as usize) & mask;
                loop {
                    let ho = idx * 16;
                    let existing = u64::from_le_bytes(hash_buf[ho..ho + 8].try_into().unwrap());
                    if existing == 0 {
                        hash_buf[ho..ho + 8].copy_from_slice(&h.to_le_bytes());
                        hash_buf[ho + 8..ho + 12].copy_from_slice(&slot.to_le_bytes());
                        hash_buf[ho + 12..ho + 16].copy_from_slice(&fm.slug_offset.to_le_bytes());
                        break;
                    }
                    idx = (idx + 1) & mask;
                }
            }

            let (title, body) = if fm.body_len > 0 {
                let bf = bodies_file.as_ref().ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "missing bodies file during rebuild for slot {slot} with body_len {}",
                            fm.body_len
                        ),
                    )
                })?;
                let bend = fm
                    .body_offset
                    .checked_add(u64::from(fm.body_len))
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "rebuild body_offset overflow"))?;
                if bend > bodies_file_len || fm.body_len as usize > MAX_DECOMPRESSED_BODY_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("corrupt body span during rebuild for slot {slot}"),
                    ));
                }
                let mut raw = vec![0_u8; fm.body_len as usize];
                bf.read_exact_at(&mut raw, fm.body_offset)?;
                let decomp = if (fm.flags & FLAG_COMPRESSED) != 0 {
                    decompress_body_bounded(&raw, slot)?
                } else {
                    raw
                };
                if decomp.len() >= 2 {
                    let tlen = u16::from_le_bytes([decomp[0], decomp[1]]) as usize;
                    if 2 + tlen <= decomp.len() {
                        let t = String::from_utf8_lossy(&decomp[2..2 + tlen]).into_owned();
                        let b = String::from_utf8_lossy(&decomp[2 + tlen..]).into_owned();
                        (t, b)
                    } else {
                        (String::new(), String::from_utf8_lossy(&decomp).into_owned())
                    }
                } else {
                    (String::new(), String::new())
                }
            } else {
                (String::new(), String::new())
            };

            visitor(slot, fm, slug, title, body);
        }

        let slug_hash_path = active_slug_hash_path(root)?;
        let slug_hash_name = slug_hash_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("slug_hash.bin");
        write_atomic_file_synced(root, slug_hash_name, &hash_buf)?;
        let slug_deltas_name = active_meta_sidecar_names(root)?.slug_deltas;
        let slug_deltas_path = root.join(&slug_deltas_name);
        if remove_file_if_exists(&slug_deltas_path)? {
            sync_dir_path(root)?;
        }
        Ok((num_slots, purged_slots))
    }
}

const MAX_DECOMPRESSED_BODY_BYTES: usize = 128 * 1024 * 1024;

fn decompress_body_bounded(raw: &[u8], slot: u32) -> io::Result<Vec<u8>> {
    let (uncomp_len, payload) = lz4_flex::block::uncompressed_size(raw).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt LZ4 size header for slot {slot}: {e}"),
        )
    })?;
    if uncomp_len > MAX_DECOMPRESSED_BODY_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "LZ4 decompressed body size {uncomp_len} exceeds limit {MAX_DECOMPRESSED_BODY_BYTES} for slot {slot}"
            ),
        ));
    }
    lz4_flex::block::decompress(payload, uncomp_len).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt LZ4 body for slot {slot}: {e}"),
        )
    })
}

static ATOMIC_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn map_dir_open_errno(root: &Path, err: rustix::io::Errno) -> io::Error {
    if err == rustix::io::Errno::LOOP
        || (err == rustix::io::Errno::NOTDIR
            && std::fs::symlink_metadata(root).is_ok_and(|m| m.file_type().is_symlink()))
    {
        return io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing symlink store root: {}", root.display()),
        );
    }
    io::Error::from(err)
}

fn ensure_dir_impl(root: &Path, enforce_mode_on_existing: bool) -> io::Result<()> {
    let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    match rustix::fs::open(root, dir_flags, Mode::empty()) {
        Ok(fd) => {
            if enforce_mode_on_existing {
                rustix::fs::fchmod(&fd, Mode::RUSR | Mode::WUSR | Mode::XUSR)
                    .map_err(io::Error::from)?;
            }
            Ok(())
        }
        Err(rustix::io::Errno::NOENT) => {
            match DirBuilder::new().recursive(true).mode(0o700).create(root) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            let fd = rustix::fs::open(root, dir_flags, Mode::empty())
                .map_err(|e| map_dir_open_errno(root, e))?;
            rustix::fs::fchmod(&fd, Mode::RUSR | Mode::WUSR | Mode::XUSR)
                .map_err(io::Error::from)?;
            Ok(())
        }
        Err(e) => Err(map_dir_open_errno(root, e)),
    }
}

pub(crate) fn ensure_dir_for_open(root: &Path) -> io::Result<()> {
    ensure_dir_impl(root, false)
}

pub(crate) fn ensure_dir_0700(root: &Path) -> io::Result<()> {
    ensure_dir_impl(root, true)
}

struct TmpFileGuard {
    path: Option<PathBuf>,
}

impl TmpFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_ref().expect("tmp path present")
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TmpFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = remove_file_if_exists(&p);
        }
    }
}

fn next_tmp_nonce(attempt: u32) -> u64 {
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut h = RandomState::new().build_hasher();
    h.write_u32(std::process::id());
    h.write_u64(seq);
    h.write_u32(attempt);
    h.finish()
}

pub(crate) fn create_unique_tmp_0600_nofollow(root: &Path, name: &str) -> io::Result<(PathBuf, File)> {
    const MAX_ATTEMPTS: u32 = 64;
    let pid = std::process::id();
    for attempt in 0..MAX_ATTEMPTS {
        let nonce = next_tmp_nonce(attempt);
        let candidate = root.join(format!("{name}.tmp.{pid}.{nonce:016x}"));
        match create_new_0600_nofollow(&candidate) {
            Ok(f) => return Ok((candidate, f)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("exhausted {MAX_ATTEMPTS} unique temp file attempts for {name}"),
    ))
}

fn map_open_errno(path: &Path, err: rustix::io::Errno) -> io::Error {
    if err == rustix::io::Errno::LOOP || err == rustix::io::Errno::ISDIR {
        return io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing symlink or non-regular file: {}", path.display()),
        );
    }
    io::Error::from(err)
}

pub(crate) fn create_new_0600_nofollow(path: &Path) -> io::Result<File> {
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let fd = rustix::fs::open(path, flags, Mode::RUSR | Mode::WUSR)
        .map_err(|e| map_open_errno(path, e))?;
    let f = File::from(fd);
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing non-regular file: {}", path.display()),
        ));
    }
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    Ok(f)
}

pub(crate) fn open_regular_rw_nofollow(path: &Path, create: bool) -> io::Result<File> {
    let mut flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    if create {
        flags |= OFlags::CREATE;
    }
    let fd = rustix::fs::open(path, flags, Mode::RUSR | Mode::WUSR)
        .map_err(|e| map_open_errno(path, e))?;
    let f = File::from(fd);
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing non-regular file: {}", path.display()),
        ));
    }
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    Ok(f)
}

pub(crate) fn open_regular_optional_file(path: &Path) -> io::Result<Option<File>> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let fd = match rustix::fs::open(path, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(rustix::io::Errno::NOENT) => return Ok(None),
        Err(e) => return Err(map_open_errno(path, e)),
    };
    let f = File::from(fd);
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing symlink or non-regular file: {}", path.display()),
        ));
    }
    Ok(Some(f))
}

pub(crate) fn open_regular_required_file(path: &Path) -> io::Result<File> {
    open_regular_optional_file(path)?.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            format!("missing required regular file: {}", path.display()),
        )
    })
}

pub(crate) fn write_atomic_file(root: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    ensure_dir_0700(root)?;
    let (tmp_path, mut f) = create_unique_tmp_0600_nofollow(root, name)?;
    let mut guard = TmpFileGuard::new(tmp_path);
    f.write_all(data)?;
    gbrain_wal::fs::sync_file_strict(&f)?;
    drop(f);
    let dst = root.join(name);
    std::fs::rename(guard.path(), &dst)?;
    guard.disarm();
    Ok(())
}

pub(crate) fn write_atomic_file_synced(root: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    write_atomic_file(root, name, data)?;
    sync_dir_path(root)?;
    Ok(())
}

pub(crate) fn sync_dir_path(root: &Path) -> io::Result<()> {
    gbrain_wal::fs::sync_dir_strict(root)
}

pub(crate) fn read_regular_optional_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let Some(mut f) = open_regular_optional_file(path)? else {
        return Ok(None);
    };
    let mut buf = Vec::new();
    io::Read::read_to_end(&mut f, &mut buf)?;
    Ok(Some(buf))
}

pub(crate) fn path_exists_no_symlink(path: &Path) -> io::Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing symlink or non-regular file: {}", path.display()),
                ));
            }
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

pub(crate) fn remove_file_if_exists(path: &Path) -> io::Result<bool> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conditional_purge_skips_slot_reused_before_overlay_lock() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-meta-cond-purge-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = DemandMetaStore::open_or_empty(&dir).unwrap();
        let sim = gbrain_wal::fs::SimDiskFs::new();
        store.apply_wal_op(&WalOp::PutPage {
            page_id: 1,
            dense_slot: 0,
            source_id: "default".into(),
            slug: "notes/initial".into(),
            title: "Initial".into(),
            page_type: "note".into(),
            body: "initial payload".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 1,
            revision: 1,
            chunks: vec![],
            edge_deltas: vec![],
            request_id: None,
            payload_sha256: None,
        });
        store.checkpoint_flush(&sim).unwrap();

        // Purge slot 0, then reuse slot 0 BEFORE conditional purge runs.
        store.apply_wal_op(&WalOp::PurgePage {
            page_id: 1,
            dense_slot: 0,
            purged_at_us: 10,
            request_id: None,
        });
        store.apply_wal_op(&WalOp::PutPage {
            page_id: 2,
            dense_slot: 0,
            source_id: "default".into(),
            slug: "notes/reused".into(),
            title: "Reused".into(),
            page_type: "note".into(),
            body: "reused payload".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            effective_date_us: 20,
            revision: 2,
            chunks: vec![],
            edge_deltas: vec![],
            request_id: None,
            payload_sha256: None,
        });

        let gen_guard = store.generation_lock.lock().unwrap();
        store
            .physical_purge_slot_locked(&gen_guard, 0, true)
            .unwrap();
        drop(gen_guard);

        let snap = ConsistentSnapshot {
            checkpoint_lsn: gbrain_contract::Lsn::ZERO,
            durable_lsn: gbrain_contract::Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: gbrain_contract::WalTailMask::default(),
        };
        let pv = store.get_page_by_slot(0, &snap).unwrap().expect("reused page must survive");
        assert_eq!(pv.slug, "notes/reused");
        assert_eq!(pv.body, "reused payload");
        for ent in std::fs::read_dir(&dir).unwrap().flatten() {
            let p = ent.path();
            if p.is_file() {
                let bytes = std::fs::read(&p).unwrap();
                assert!(
                    !bytes.windows(b"notes/initial".len()).any(|w| w == b"notes/initial"),
                    "purged slug must be physically removed from {}",
                    p.display()
                );
                assert!(
                    !bytes.windows(b"initial payload".len()).any(|w| w == b"initial payload"),
                    "purged body must be physically removed from {}",
                    p.display()
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
