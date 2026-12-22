//! Read-only `PGLite` / `GBrain` export bundle migration into `gbrain-next` with 100% parity checks.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use gbrain_next::{
    Brain, Error, OpenOptions, PutPageRequest, clamp_member_page_readers,
    has_folder_access_rulebook, split_frontmatter,
};
use gbrain_next_domain::{
    AclRef, MEMBER_PAGE_PREFIX, MIN_SAFE_I64, MemberId, PageId, PageReaders, PageSlug, Principal,
    QualifiedRuleId, RequestId, SafeText, SourceNamespace, TimestampUs, normalize_alias,
    parse_withdrawn_tag,
};
use gbrain_next_index::{
    DEFAULT_TARGET_CHUNK_WORDS, extract_wiki_links, parse_document, parse_facts_fence,
    redact_legacy_forgotten_rows,
};
use gbrain_next_storage::{
    DurabilityMode, FactWithdrawalInput, LinkRow, LinkWriteInput, MAX_BATCH_BYTES,
    MAX_DECODE_STRING_BYTES, PageMetaRow, PolicyKey, STORE_FILE_NAME, WriteBatch, WriteOp,
    encode_body_blob, fact_fingerprint_v1_hex, fact_fingerprint_v2_hex, legacy_withdrawn_prefix_16,
    normalize_sections, now_utc_us,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const DEFAULT_MD_TS_US: i64 = 1_700_000_000 * 1_000_000;

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct RawPolicy {
    is_private: bool,
    owner_only: bool,
    #[serde(default = "default_true")]
    is_safe_chunk: bool,
    nobody: bool,
    readable_by: Option<Vec<String>>,
    folder_rule_ids: Vec<String>,
    is_derived: bool,
    derived_origin_restricted: bool,
    derived_from_other_member_memory: bool,
    derived_origin_labelled_for: Vec<String>,
    member_owner_id: Option<String>,
}

#[derive(Default)]
struct LoadStats {
    from_markdown: bool,
    default_timestamp_fallbacks: u64,
    source_provenance_fallbacks: u64,
    unanchored_source_pages: u64,
}

fn regular_file_if_present(path: &Path, label: &str) -> Result<bool, Error> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => Err(Error::invalid_argument(
            "from-pglite",
            format!("{label} must be a regular file, not a symlink"),
        )),
        Ok(m) => Ok(m.file_type().is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn parse_ascii_u32(slice: &str) -> Option<u32> {
    if slice.is_empty() || !slice.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    slice.parse().ok()
}

fn parse_iso_date_us(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if !trimmed.is_ascii() || trimmed.len() < 10 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = i64::from(parse_ascii_u32(&trimmed[0..4])?);
    let month = parse_ascii_u32(&trimmed[5..7])?;
    let day = parse_ascii_u32(&trimmed[8..10])?;
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_d = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day == 0 || day > max_d {
        return None;
    }
    let (hh, mm, ss, frac_us, tz_offset_secs): (i64, i64, i64, i64, i64) = if trimmed.len() == 10 {
        (0, 0, 0, 0, 0)
    } else if trimmed.len() >= 19
        && matches!(bytes[10], b'T' | b't' | b' ')
        && bytes[13] == b':'
        && bytes[16] == b':'
    {
        let rest = &trimmed[19..];
        let (parsed_frac_us, tz_part) = if let Some(after_dot) = rest.strip_prefix('.') {
            let dig_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
            if dig_len == 0 {
                return None;
            }
            let mut acc = 0_i64;
            let mut scale = 100_000_i64;
            for ch in after_dot.bytes().take(dig_len.min(6)) {
                acc += i64::from(ch - b'0') * scale;
                scale /= 10;
            }
            (acc, &after_dot[dig_len..])
        } else {
            (0_i64, rest)
        };
        let off_secs = if tz_part.is_empty() || tz_part == "Z" || tz_part == "z" {
            0_i64
        } else if tz_part.len() == 6
            && matches!(tz_part.as_bytes()[0], b'+' | b'-')
            && tz_part.as_bytes()[3] == b':'
        {
            let sign = if tz_part.as_bytes()[0] == b'+' {
                1_i64
            } else {
                -1_i64
            };
            let off_h = i64::from(parse_ascii_u32(&tz_part[1..3])?);
            let off_m = i64::from(parse_ascii_u32(&tz_part[4..6])?);
            if off_h > 23 || off_m > 59 {
                return None;
            }
            sign * (off_h * 3600 + off_m * 60)
        } else {
            return None;
        };
        let hour = i64::from(parse_ascii_u32(&trimmed[11..13])?);
        let min = i64::from(parse_ascii_u32(&trimmed[14..16])?);
        let sec = i64::from(parse_ascii_u32(&trimmed[17..19])?);
        if hour > 23 || min > 59 || sec > 59 {
            return None;
        }
        (hour, min, sec, parsed_frac_us, off_secs)
    } else {
        return None;
    };
    let y_adj = year - i64::from(month <= 2);
    let era = y_adj.div_euclid(400);
    let yoe = y_adj.rem_euclid(400);
    let mp = i64::from(month) + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hh * 3600 + mm * 60 + ss)?
        .checked_sub(tz_offset_secs)?;
    let us = secs.checked_mul(1_000_000)?.checked_add(frac_us)?;
    TimestampUs::new(us).ok().map(TimestampUs::get)
}

struct PreparedPage {
    source: SourceNamespace,
    slug: PageSlug,
    title: String,
    page_type: String,
    body: String,
    effective_date_us: TimestampUs,
    policy: PolicyKey,
    member_owner_id: Option<MemberId>,
    aliases: Vec<String>,
    links: Vec<LinkWriteInput>,
    parse_body_acl: bool,
}

const fn default_true() -> bool {
    true
}
fn opt_str<'a>(v: &'a Value, k: &str) -> Result<Option<&'a str>, Error> {
    match v.get(k).filter(|x| !x.is_null()) {
        None => Ok(None),
        Some(x) => x
            .as_str()
            .map(Some)
            .ok_or_else(|| Error::invalid_argument(k, "expected string")),
    }
}

/// Computes a deterministic SHA-256 digest over all file paths and contents under `root`.
pub fn directory_tree_digest(root: &Path) -> Result<String, Error> {
    if root.is_file() {
        let mut h = Sha256::new();
        std::io::copy(&mut fs::File::open(root)?, &mut h)?;
        return Ok(format!("{:x}", h.finalize()));
    }
    let mut files = Vec::new();
    walk(root, root, &mut files)?;
    files.sort();
    let mut h = Sha256::new();
    for (rel, abs) in files {
        h.update(rel.as_bytes());
        h.update([0u8]);
        std::io::copy(&mut fs::File::open(&abs)?, &mut h)?;
        h.update([0xffu8]);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn contains_pg_version(dir: &Path) -> Result<bool, Error> {
    if !dir.is_dir() {
        return Ok(false);
    }
    for ent in fs::read_dir(dir)? {
        let ent = ent?;
        let ft = ent.file_type()?;
        if (ft.is_file() || ft.is_symlink())
            && ent.file_name() == "PG_VERSION"
            && ent.path().is_file()
        {
            return Ok(true);
        }
        if ft.is_dir() && contains_pg_version(&ent.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn walk(root: &Path, cur: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<(), Error> {
    for ent in fs::read_dir(cur)? {
        let ent = ent?;
        let (p, ft) = (ent.path(), ent.file_type()?);
        if ft.is_dir() {
            walk(root, &p, out)?;
        } else if ft.is_file() {
            let rel = p
                .strip_prefix(root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, p));
        }
    }
    Ok(())
}

fn resolve_abs(p: &Path) -> Result<PathBuf, Error> {
    if p.exists() {
        return Ok(fs::canonicalize(p)?);
    }
    let (mut cur, mut tail) = (p.to_path_buf(), Vec::new());
    while !cur.exists() {
        let Some(name) = cur.file_name() else { break };
        tail.push(name.to_os_string());
        match cur.parent() {
            Some(par) if !par.as_os_str().is_empty() => cur = par.to_path_buf(),
            _ => {
                cur = std::env::current_dir()?;
                break;
            }
        }
    }
    let mut base = fs::canonicalize(&cur)?;
    tail.into_iter().rev().for_each(|s| base.push(s));
    Ok(base)
}

fn parse_strict_ts(raw: Option<&Value>, field: &str, fallback: i64) -> Result<TimestampUs, Error> {
    match raw {
        None | Some(Value::Null) => Ok(TimestampUs::new(fallback)?),
        Some(v) => {
            let n = v.as_i64().ok_or_else(|| {
                Error::invalid_argument(field, format!("expected integer microseconds, got {v}"))
            })?;
            Ok(TimestampUs::new(n)?)
        }
    }
}

fn apply_derived_page_type_policy(ptype: &str, pol: &mut PolicyKey) {
    let t_low = ptype.trim().to_ascii_lowercase();
    if matches!(t_low.as_str(), "atom" | "question" | "concept" | "event") {
        pol.is_derived = true;
        pol.derived_origin_restricted = true;
        pol.is_private = true;
        if t_low == "question" {
            pol.owner_only = true;
        }
    }
}

fn derive_member_owner(slug: &PageSlug) -> Option<MemberId> {
    slug.as_str()
        .strip_prefix(MEMBER_PAGE_PREFIX)
        .and_then(|rest| rest.split('/').next())
        .and_then(|id| MemberId::new(id).ok())
}

/// Migrates a `PGLite` / `GBrain` export bundle strictly read-only into `target`.
pub fn migrate_from_pglite(
    src_path: &Path,
    target: &Path,
    dry_run: bool,
    durability: DurabilityMode,
) -> Result<Value, Error> {
    let src_norm: PathBuf = src_path.components().collect();
    if fs::symlink_metadata(&src_norm).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(Error::invalid_argument(
            "from-pglite",
            "source path must not be a symlink",
        ));
    }
    match fs::symlink_metadata(src_path) {
        Ok(m) if m.file_type().is_symlink() => {
            return Err(Error::invalid_argument(
                "from-pglite",
                "source path must not be a symlink",
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(Error::not_found(Some(format!(
                "source missing: {}",
                src_path.display()
            ))));
        }
        Err(e) => return Err(e.into()),
    }
    if !dry_run {
        let (sa, ta) = (resolve_abs(src_path)?, resolve_abs(target)?);
        if ta == sa || ta.starts_with(&sa) || sa.starts_with(&ta) {
            return Err(Error::invalid_argument(
                "brain",
                "target overlaps --from-pglite source",
            ));
        }
    }
    if contains_pg_version(src_path)? {
        let msg = "Export first ('gbrain export --dir <out>' then 'gbrain-next migrate --from-pglite <out>'); source untouched.";
        return Err(Error::capability_unsupported("raw_pglite_heap", msg));
    }
    let d0 = directory_tree_digest(src_path)?;
    let (raw_pages, top_links, lstats) = load_source(src_path)?;
    let from_markdown = lstats.from_markdown;
    if !dry_run && target.join(STORE_FILE_NAME).exists() {
        let existing = Brain::open(target, OpenOptions::read_only().with_degraded_index(true))?
            .verify_integrity()?;
        if existing.page_count > 0 {
            return Err(Error::invalid_argument(
                "brain",
                "target brain must be empty before migration",
            ));
        }
    }
    let mut known = HashSet::with_capacity(raw_pages.len());
    for p in &raw_pages {
        if !p.is_object() {
            return Err(Error::invalid_argument(
                "pages",
                "each page must be a JSON object",
            ));
        }
        let ns = opt_str(p, "source")?.unwrap_or("migrated");
        let sl = opt_str(p, "slug")?.ok_or_else(|| Error::invalid_argument("slug", "missing"))?;
        let src_v = SourceNamespace::new(ns)?;
        let sl_v = PageSlug::new(sl)?;
        if !known.insert((src_v.as_str().to_owned(), sl_v.as_str().to_owned())) {
            return Err(Error::invalid_argument(
                "slug",
                format!("duplicate page '{}/{}'", src_v.as_str(), sl_v.as_str()),
            ));
        }
    }
    let mut by_page: BTreeMap<(String, String), Vec<Value>> = BTreeMap::new();
    for l in top_links {
        if !l.is_object() {
            return Err(Error::invalid_argument(
                "links",
                "each link must be a JSON object",
            ));
        }
        let sl = opt_str(&l, "from_slug")?
            .ok_or_else(|| Error::invalid_argument("links", "missing from_slug"))?;
        let ns = SourceNamespace::new(opt_str(&l, "from_source")?.unwrap_or("migrated"))?;
        let sl_v = PageSlug::new(sl)?;
        let key = (ns.as_str().to_owned(), sl_v.as_str().to_owned());
        if !known.contains(&key) {
            return Err(Error::invalid_argument(
                "links",
                format!("orphan link from '{}/{}'", key.0, key.1),
            ));
        }
        by_page.entry(key).or_default().push(l);
    }

    // Complete read-only preflight validation before opening or mutating target.
    let default_ts = if from_markdown {
        DEFAULT_MD_TS_US
    } else {
        now_utc_us().max(1)
    };
    let mut prepared = Vec::with_capacity(raw_pages.len());
    let mut migrated_withdrawals: Vec<FactWithdrawalInput> = Vec::new();
    let mut links_source = 0_u64;
    for p in &raw_pages {
        let source = SourceNamespace::new(opt_str(p, "source")?.unwrap_or("migrated"))?;
        let slug = PageSlug::new(
            opt_str(p, "slug")?.ok_or_else(|| Error::invalid_argument("slug", "missing"))?,
        )?;
        if slug.as_str().split('/').any(|s| s.starts_with('.')) {
            return Err(Error::invalid_argument(
                "slug",
                "dot-prefixed slug segments (including '.gbrain') are reserved and not permitted",
            ));
        }
        let title = opt_str(p, "title")?.unwrap_or(slug.as_str()).to_owned();
        if title.trim().is_empty() {
            return Err(Error::invalid_argument("title", "must not be empty"));
        }
        let title_safe = SafeText::new(title.clone())?;
        let raw_pt = match opt_str(p, "page_type")? {
            Some(s) => Some(s),
            None => opt_str(p, "type")?,
        }
        .unwrap_or("note");
        let page_type = if raw_pt.trim().is_empty() {
            "note".to_owned()
        } else {
            raw_pt.to_owned()
        };
        let _ = SafeText::new(page_type.clone())?;
        let mut body = opt_str(p, "body")?.unwrap_or("").to_owned();
        if body.len() > MAX_BATCH_BYTES {
            return Err(Error::invalid_argument(
                "body",
                format!("body exceeds MAX_BATCH_BYTES ({MAX_BATCH_BYTES})"),
            ));
        }
        let effective_date_us =
            parse_strict_ts(p.get("effective_date_us"), "effective_date_us", default_ts)?;
        let aliases = match p.get("aliases") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => {
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let s = item.as_str().ok_or_else(|| {
                        Error::invalid_argument("aliases", "expected array of strings")
                    })?;
                    if !normalize_alias(s).is_empty() {
                        let _ = SafeText::new(s)?;
                        out.push(s.to_owned());
                    }
                }
                out
            }
            Some(_) => {
                return Err(Error::invalid_argument(
                    "aliases",
                    "expected array of strings",
                ));
            }
        };
        let has_explicit_policy = p.get("policy").is_some_and(|v| !v.is_null());
        let parse_body_acl = from_markdown || !has_explicit_policy;
        let (policy, raw_owner) = build_policy(&source, p.get("policy"))?;
        let owner_s = opt_str(p, "member_owner_id")?
            .map(str::to_owned)
            .or(raw_owner);
        let member_owner_id = if let Some(rest) = slug.as_str().strip_prefix(MEMBER_PAGE_PREFIX) {
            let derived = derive_member_owner(&slug);
            if !rest.is_empty() && !rest.contains('/') {
                // Mirror Storage overlay::resolve_member_owner: single-segment memory/members/<id> requires valid MemberId.
                let inferred = MemberId::new(rest)?;
                if let Some(id) = owner_s {
                    let parsed = MemberId::new(id)?;
                    if parsed != inferred {
                        return Err(Error::invalid_argument(
                            "member_owner_id",
                            "explicit member_owner_id conflicts with memory/members/<id> slug",
                        ));
                    }
                }
                Some(inferred)
            } else if let Some(id) = owner_s {
                let parsed = MemberId::new(id)?;
                if derived.as_ref() != Some(&parsed) {
                    return Err(Error::invalid_argument(
                        "member_owner_id",
                        "explicit member_owner_id conflicts with memory/members/<id> slug",
                    ));
                }
                Some(parsed)
            } else {
                derived
            }
        } else {
            owner_s.map(MemberId::new).transpose()?
        };
        let mut raw_links = match p.get("links") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => arr.clone(),
            Some(_) => return Err(Error::invalid_argument("links", "expected array")),
        };
        if let Some(ex) = by_page.get(&(source.as_str().into(), slug.as_str().into())) {
            raw_links.extend(ex.iter().cloned());
        }
        let mut links = parse_links(&source, &raw_links)?;
        let page_facts = parse_facts_fence(&body, &slug);
        let mut page_struck_keys: HashSet<String> = HashSet::new();
        for frow in &page_facts {
            if !frow.active && (frow.forgotten || parse_withdrawn_tag(&frow.claim).is_some()) {
                if let Some(hex) = parse_withdrawn_tag(&frow.claim) {
                    if hex.len() == 64 {
                        page_struck_keys.insert(format!("v2:{hex}"));
                        page_struck_keys.insert(format!("v1:{hex}"));
                    } else {
                        page_struck_keys.insert(format!("l16:{hex}"));
                    }
                } else if !frow.claim.trim().is_empty() {
                    let v2 = fact_fingerprint_v2_hex(&frow.claim);
                    let v1 = fact_fingerprint_v1_hex(&frow.claim);
                    let l16 = legacy_withdrawn_prefix_16(&frow.claim);
                    page_struck_keys.insert(format!("v2:{v2}"));
                    page_struck_keys.insert(format!("v1:{v1}"));
                    page_struck_keys.insert(format!("l16:{l16}"));
                    page_struck_keys.insert(format!("l16:{}", &v2[..16]));
                    if frow.forgotten {
                        migrated_withdrawals.push(FactWithdrawalInput::for_claim(
                            source.clone(),
                            Some(slug.clone()),
                            &frow.claim,
                            effective_date_us,
                            SafeText::new("legacy_migrated")?,
                        ));
                    }
                }
            }
        }
        if !page_struck_keys.is_empty() {
            for frow in &page_facts {
                if frow.active || (!frow.forgotten && parse_withdrawn_tag(&frow.claim).is_none()) {
                    let v2 = fact_fingerprint_v2_hex(&frow.claim);
                    let v1 = fact_fingerprint_v1_hex(&frow.claim);
                    let l16 = legacy_withdrawn_prefix_16(&frow.claim);
                    if page_struck_keys.contains(&format!("v2:{v2}"))
                        || page_struck_keys.contains(&format!("v1:{v1}"))
                        || page_struck_keys.contains(&format!("l16:{l16}"))
                        || page_struck_keys.contains(&format!("l16:{}", &v2[..16]))
                    {
                        return Err(Error::fact_withdrawn(Some(frow.row_num), &v2[..16]));
                    }
                }
            }
        }
        let (redacted_body, n_redacted) = redact_legacy_forgotten_rows(&body);
        if n_redacted > 0 {
            let old_w: HashSet<(String, String)> =
                extract_wiki_links(&body, &source, effective_date_us)
                    .into_iter()
                    .map(|l| {
                        (
                            l.to_source.as_str().to_owned(),
                            l.to_slug.as_str().to_owned(),
                        )
                    })
                    .collect();
            let new_w: HashSet<(String, String)> =
                extract_wiki_links(&redacted_body, &source, effective_date_us)
                    .into_iter()
                    .map(|l| {
                        (
                            l.to_source.as_str().to_owned(),
                            l.to_slug.as_str().to_owned(),
                        )
                    })
                    .collect();
            links.retain(|l| {
                if l.link_type.as_str() != "wiki_link" {
                    return true;
                }
                let key = (
                    l.to_source.as_str().to_owned(),
                    l.to_slug.as_str().to_owned(),
                );
                !old_w.contains(&key) || new_w.contains(&key)
            });
            body = redacted_body;
        }
        links_source += links.len() as u64;
        let parsed_doc = parse_document(
            "document.md",
            &body,
            &source,
            &policy,
            DEFAULT_TARGET_CHUNK_WORDS,
            effective_date_us,
        )?;
        let pp = parsed_doc.page_type.as_str();
        let effective_page_type = if !parse_body_acl {
            if page_type.trim().is_empty() {
                "note".to_owned()
            } else {
                page_type
            }
        } else if page_type.trim().is_empty() || (page_type == "note" && pp != "note") {
            pp.to_owned()
        } else {
            page_type
        };
        let mut expected_policy = if parse_body_acl {
            parsed_doc.policy.clone()
        } else {
            policy
        };
        apply_derived_page_type_policy(&effective_page_type, &mut expected_policy);
        expected_policy.page_readers =
            clamp_member_page_readers(&slug, &expected_policy.page_readers);
        let expected_policy = expected_policy.canonicalized();
        // Mirror storage WriteBatch::validate (precheck_raw_op_bytes) row & batch size caps in preflight before touching target.
        let sum_ps = |ps: &[Principal]| {
            ps.iter().fold(0_usize, |a, r| {
                a.saturating_add(r.as_str().len().saturating_add(4))
            })
        };
        let rules_n = expected_policy
            .folder_rule_ids
            .iter()
            .fold(0_usize, |a, r| {
                a.saturating_add(r.as_str().len().saturating_add(4))
            });
        let readers_n = match &expected_policy.page_readers {
            PageReaders::AllowList(ps) => sum_ps(ps),
            _ => 0,
        };
        let pol_n = expected_policy
            .source_id
            .as_str()
            .len()
            .saturating_add(rules_n)
            .saturating_add(readers_n)
            .saturating_add(sum_ps(&expected_policy.derived_origin_labelled_for));
        let pol_bytes = expected_policy.encode();
        if pol_n > MAX_DECODE_STRING_BYTES || pol_bytes.len() > MAX_DECODE_STRING_BYTES {
            return Err(Error::invalid_argument(
                "policy",
                format!("policy exceeds {MAX_DECODE_STRING_BYTES} bytes"),
            ));
        }
        let spans = normalize_sections(&body, &parsed_doc.sections)?;
        let body_blob = encode_body_blob(&body, &spans)?;
        let meta_probe = PageMetaRow {
            dense_slot: u32::MAX,
            page_id: PageId::new(1)?,
            source_id: source.clone(),
            slug: slug.clone(),
            title: title_safe,
            member_owner_id: member_owner_id.clone(),
            page_type: SafeText::new(effective_page_type.clone())?,
            acl_ref: AclRef(u32::MAX),
            effective_date_us,
            deleted_at_us: Some(TimestampUs::new(MIN_SAFE_I64)?),
            revision: u64::MAX,
            body_len: body.len() as u32,
            chunk_count: parsed_doc.chunks.len() as u32,
        }
        .encode();
        if meta_probe.len() > MAX_DECODE_STRING_BYTES {
            return Err(Error::invalid_argument(
                "page",
                format!("encoded PAGE_META exceeds {MAX_DECODE_STRING_BYTES} bytes"),
            ));
        }
        let mut all_aliases = aliases.clone();
        if parse_body_acl {
            all_aliases.extend(parsed_doc.aliases.iter().map(|a| a.as_str().to_owned()));
        }
        let mut alias_bytes = 0_usize;
        for al in &all_aliases {
            if al.len() > MAX_DECODE_STRING_BYTES {
                return Err(Error::invalid_argument(
                    "aliases",
                    format!("alias exceeds {MAX_DECODE_STRING_BYTES} bytes"),
                ));
            }
            alias_bytes = alias_bytes.saturating_add(al.len().saturating_add(8));
        }
        let mut all_links = parsed_doc.links;
        all_links.extend(links.iter().cloned());
        let mut links_bytes = 0_usize;
        for lk in &all_links {
            let raw_lb = lk
                .link_type
                .as_str()
                .len()
                .saturating_add(lk.to_source.as_str().len())
                .saturating_add(lk.to_slug.as_str().len())
                .saturating_add(32);
            let lenc = LinkRow {
                from_slot: u32::MAX,
                link_type: lk.link_type.clone(),
                to_source: lk.to_source.clone(),
                to_slug: lk.to_slug.clone(),
                created_at_us: lk.created_at_us,
            }
            .encode();
            if raw_lb > MAX_DECODE_STRING_BYTES || lenc.len() > MAX_DECODE_STRING_BYTES {
                return Err(Error::invalid_argument(
                    "links",
                    format!("LinkRow exceeds {MAX_DECODE_STRING_BYTES} bytes"),
                ));
            }
            links_bytes = links_bytes.saturating_add(raw_lb.max(lenc.len()));
        }
        let est_batch = body
            .len()
            .max(body_blob.len())
            .saturating_add(pol_n.max(pol_bytes.len()))
            .saturating_add(meta_probe.len())
            .saturating_add(alias_bytes)
            .saturating_add(links_bytes)
            .saturating_add(parsed_doc.chunks.len().saturating_mul(24))
            .saturating_add(spans.len().saturating_mul(32))
            .saturating_add(256);
        if est_batch > MAX_BATCH_BYTES {
            return Err(Error::invalid_argument(
                "page",
                format!("page batch exceeds MAX_BATCH_BYTES ({MAX_BATCH_BYTES})"),
            ));
        }
        prepared.push(PreparedPage {
            source,
            slug,
            title,
            page_type: effective_page_type,
            body,
            effective_date_us,
            policy: expected_policy,
            member_owner_id,
            aliases,
            links,
            parse_body_acl,
        });
    }

    let pages_source = prepared.len() as u64;
    let unresolved_wiki_links: u64 = if from_markdown {
        prepared
            .iter()
            .flat_map(|pg| extract_wiki_links(&pg.body, &pg.source, pg.effective_date_us))
            .filter(|wl| {
                !known.contains(&(
                    wl.to_source.as_str().to_owned(),
                    wl.to_slug.as_str().to_owned(),
                ))
            })
            .count() as u64
    } else {
        0
    };
    let degraded_md = lstats.default_timestamp_fallbacks > 0
        || lstats.source_provenance_fallbacks > 0
        || lstats.unanchored_source_pages > 0
        || unresolved_wiki_links > 0;
    if dry_run {
        let d1 = directory_tree_digest(src_path)?;
        let tl_ok = lstats.default_timestamp_fallbacks == 0;
        let parity = d0 == d1 && !degraded_md;
        return Ok(json!({
            "dry_run": true,
            "source_path": src_path.display().to_string(),
            "target_dir": target.display().to_string(),
            "source_digest_before": d0,
            "source_digest_after": d1,
            "source_untouched": d0 == d1,
            "pages_source": pages_source,
            "pages_migrated": 0,
            "chunks_total": 0,
            "links_source": links_source,
            "links_verified": 0,
            "aliases_verified": 0,
            "acl_policies_preserved": 0,
            "default_timestamp_fallbacks": lstats.default_timestamp_fallbacks,
            "source_provenance_fallbacks": lstats.source_provenance_fallbacks,
            "unanchored_source_pages": lstats.unanchored_source_pages,
            "unresolved_wiki_links": unresolved_wiki_links,
            "timeline_parity_ok": tl_ok,
            "parity_100_percent": parity,
            "degraded": degraded_md,
            "ok": d0 == d1,
        }));
    }

    let brain = Brain::open(target, OpenOptions::default().with_durability(durability))?;
    if brain.doctor()?.page_count > 0 {
        return Err(Error::invalid_argument(
            "brain",
            "target brain must be empty before migration",
        ));
    }
    let local = brain.local();
    for (ci, chunk) in migrated_withdrawals.chunks(256).enumerate() {
        local.commit_batch(&WriteBatch {
            request_id: RequestId::new(format!("migrate-fw-{ci}"))?,
            ops: vec![WriteOp::RecordFactWithdrawals(chunk.to_vec())],
        })?;
    }
    for pg in &prepared {
        let mut req = PutPageRequest::new(
            pg.source.clone(),
            pg.slug.clone(),
            pg.title.clone(),
            pg.body.clone(),
        );
        req.page_type.clone_from(&pg.page_type);
        req.aliases.clone_from(&pg.aliases);
        req.extra_links.clone_from(&pg.links);
        req.updated_at_us = Some(pg.effective_date_us);
        let pk = (!pg.parse_body_acl).then(|| pg.policy.clone());
        req.policy_key = pk;
        req.ignore_body_frontmatter = !pg.parse_body_acl;
        req.member_owner_id = pg.member_owner_id.as_ref().map(|m| m.as_str().to_owned());
        local.put_page(req)?;
    }

    let (mut pv, mut chunks, mut lv, mut av, mut acls) = (0_u64, 0_u64, 0_u64, 0_u64, 0_u64);
    let mut ok = true;
    for pg in &prepared {
        let doc = local.get_page(&pg.source, &pg.slug)?;
        let persisted_pol = local.page_policy(&pg.source, &pg.slug)?;
        let expected_links: HashSet<_> = pg
            .links
            .iter()
            .map(|l| {
                (
                    l.to_source.as_str(),
                    l.to_slug.as_str(),
                    l.link_type.as_str(),
                )
            })
            .collect();
        let actual_links: HashSet<_> = doc
            .links
            .iter()
            .map(|l| {
                (
                    l.to_source.as_str(),
                    l.to_slug.as_str(),
                    l.link_type.as_str(),
                )
            })
            .collect();
        let links_ok = expected_links.is_subset(&actual_links);
        let actual_aliases: HashSet<_> = doc.aliases.iter().map(|a| normalize_alias(a)).collect();
        let aliases_ok = pg
            .aliases
            .iter()
            .all(|a| actual_aliases.contains(&normalize_alias(a)));
        let policy_ok = persisted_pol.canonicalized() == pg.policy.canonicalized();
        let owner_ok = doc.meta.member_owner_id == pg.member_owner_id;
        let fields_ok = doc.body == pg.body
            && doc.meta.title.as_str() == pg.title
            && doc.meta.page_type.as_str() == pg.page_type
            && doc.meta.effective_date_us == pg.effective_date_us
            && policy_ok
            && owner_ok
            && links_ok
            && aliases_ok;
        if fields_ok {
            pv += 1;
            lv += expected_links.len() as u64;
        } else {
            ok = false;
        }
        chunks += u64::from(doc.meta.chunk_count);
        av += doc.aliases.len() as u64;
        if policy_ok && persisted_pol != PolicyKey::public_world(pg.source.clone()) {
            acls += 1;
        }
    }
    let tl = local.timeline(None, None, prepared.len().saturating_add(16))?;
    let tl_order_ok = tl.len() as u64 == pages_source
        && tl
            .windows(2)
            .all(|w| w[0].effective_date_us >= w[1].effective_date_us);
    let tl_ok = tl_order_ok && lstats.default_timestamp_fallbacks == 0;
    let d1 = directory_tree_digest(src_path)?;
    let core_ok = ok && pv == pages_source && lv == links_source && tl_order_ok && d0 == d1;
    let parity = core_ok && tl_ok && !degraded_md;
    Ok(json!({
        "dry_run": false,
        "source_path": src_path.display().to_string(),
        "target_dir": target.display().to_string(),
        "source_digest_before": d0,
        "source_digest_after": d1,
        "source_untouched": d0 == d1,
        "pages_source": pages_source,
        "pages_migrated": pv,
        "chunks_total": chunks,
        "links_source": links_source,
        "links_verified": lv,
        "aliases_verified": av,
        "acl_policies_preserved": acls,
        "default_timestamp_fallbacks": lstats.default_timestamp_fallbacks,
        "source_provenance_fallbacks": lstats.source_provenance_fallbacks,
        "unanchored_source_pages": lstats.unanchored_source_pages,
        "unresolved_wiki_links": unresolved_wiki_links,
        "timeline_parity_ok": tl_ok,
        "parity_100_percent": parity,
        "degraded": !parity && core_ok,
        "ok": core_ok,
    }))
}

fn parse_links(src: &SourceNamespace, raw: &[Value]) -> Result<Vec<LinkWriteInput>, Error> {
    let (mut out, mut seen) = (Vec::new(), HashSet::new());
    for l in raw {
        if !l.is_object() {
            return Err(Error::invalid_argument(
                "links",
                "each link must be a JSON object",
            ));
        }
        let to_s = opt_str(l, "to_slug")?
            .ok_or_else(|| Error::invalid_argument("links", "missing to_slug"))?;
        let to_src =
            opt_str(l, "to_source")?.map_or_else(|| Ok(src.clone()), SourceNamespace::new)?;
        let ts = parse_strict_ts(l.get("created_at_us"), "created_at_us", 1)?;
        let (lt, to_slug) = (
            SafeText::new(opt_str(l, "link_type")?.unwrap_or("mentions"))?,
            PageSlug::new(to_s)?,
        );
        let key = (
            to_src.as_str().to_owned(),
            to_slug.as_str().to_owned(),
            lt.as_str().to_owned(),
        );
        if seen.insert(key) {
            out.push(LinkWriteInput {
                link_type: lt,
                to_source: to_src,
                to_slug,
                created_at_us: ts,
            });
        }
    }
    Ok(out)
}

fn build_policy(
    src: &SourceNamespace,
    raw: Option<&Value>,
) -> Result<(PolicyKey, Option<String>), Error> {
    let mut pol = PolicyKey::public_world(src.clone());
    let Some(v) = raw.filter(|v| !v.is_null()) else {
        return Ok((pol, None));
    };
    let p: RawPolicy = serde_json::from_value(v.clone())
        .map_err(|e| Error::invalid_argument("policy", format!("invalid ACL policy: {e}")))?;
    (pol.is_private, pol.owner_only, pol.is_safe_chunk) =
        (p.is_private, p.owner_only, p.is_safe_chunk);
    (
        pol.is_derived,
        pol.derived_origin_restricted,
        pol.derived_from_other_member_memory,
    ) = (
        p.is_derived,
        p.derived_origin_restricted,
        p.derived_from_other_member_memory,
    );
    for m in p.derived_origin_labelled_for {
        pol.derived_origin_labelled_for
            .push(Principal::parse_strict(&m)?);
    }
    if p.nobody {
        pol.page_readers = PageReaders::Nobody;
    } else if let Some(arr) = p.readable_by {
        let r = arr
            .iter()
            .map(|s| Principal::parse_strict(s.as_str()))
            .collect::<Result<Vec<_>, _>>()?;
        pol.page_readers = if r.is_empty() {
            PageReaders::Nobody
        } else {
            PageReaders::AllowList(r)
        };
    }
    for r in p.folder_rule_ids {
        pol.folder_rule_ids.push(QualifiedRuleId::new(r)?);
    }
    Ok((pol, p.member_owner_id))
}

fn strip_unquoted_yaml_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'#' && (i == 0 || matches!(bytes[i - 1], b' ' | b'\t')) {
            return s[..i].trim_end();
        }
    }
    s.trim_end()
}

fn parse_yaml_scalar_value(raw_v: &str) -> String {
    let t = raw_v.trim();
    if let Some(rest) = t.strip_prefix('"') {
        let mut esc = false;
        for (i, c) in rest.char_indices() {
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                let quoted = &t[..=i + 1];
                return serde_json::from_str::<String>(quoted)
                    .unwrap_or_else(|_| rest[..i].to_owned());
            }
        }
        return strip_unquoted_yaml_comment(t).trim_matches('"').to_owned();
    }
    if let Some(rest) = t.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = rest.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    let _ = chars.next();
                    out.push('\'');
                } else {
                    return out;
                }
            } else {
                out.push(c);
            }
        }
        return strip_unquoted_yaml_comment(t).trim_matches('\'').to_owned();
    }
    strip_unquoted_yaml_comment(t).to_owned()
}

fn parse_md_fm_scalars(body: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Some(raw_fm) = split_frontmatter(body).0 else {
        return map;
    };
    for line in raw_fm.lines() {
        let rl = line.strip_suffix('\r').unwrap_or(line);
        if rl.starts_with([' ', '\t']) {
            continue;
        }
        let tr = rl.trim();
        if tr.is_empty() || tr.starts_with('#') || tr.starts_with('-') {
            continue;
        }
        if let Some((k, v)) = tr.split_once(':') {
            let key = k.trim().trim_matches(['"', '\'']).to_ascii_lowercase();
            let raw_v = v.trim();
            if raw_v.is_empty() || raw_v.starts_with('[') {
                continue;
            }
            let val = parse_yaml_scalar_value(raw_v);
            if !val.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

fn parse_md_fm_links(body: &str) -> Result<Vec<Value>, Error> {
    let Some(raw_fm) = split_frontmatter(body).0 else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    let mut in_links = false;
    for line in raw_fm.lines() {
        let rl = line.strip_suffix('\r').unwrap_or(line);
        let tr = rl.trim();
        if tr.is_empty() || tr.starts_with('#') {
            continue;
        }
        let is_col0_seq = rl.starts_with('-')
            && rl
                .as_bytes()
                .get(1)
                .is_none_or(|b| matches!(b, b' ' | b'\t'));
        if in_links && is_col0_seq {
            return Err(Error::invalid_argument(
                "gbrain_links",
                "0-indented gbrain_links items are not supported; indent with spaces",
            ));
        }
        if in_links
            && rl
                .bytes()
                .take_while(|b| matches!(b, b' ' | b'\t'))
                .any(|b| b == b'\t')
        {
            return Err(Error::invalid_argument(
                "gbrain_links",
                "tab-indented gbrain_links items are not supported; indent with spaces",
            ));
        }
        if !rl.starts_with([' ', '\t']) {
            in_links = false;
            if let Some((k, v)) = rl.split_once(':')
                && k.trim()
                    .trim_matches(['"', '\''])
                    .eq_ignore_ascii_case("gbrain_links")
            {
                let v_clean = strip_unquoted_yaml_comment(v.trim());
                if v_clean.is_empty() {
                    in_links = true;
                } else if v_clean != "[]" {
                    return Err(Error::invalid_argument(
                        "gbrain_links",
                        "inline non-empty gbrain_links values are not supported; use a space-indented block list or []",
                    ));
                }
            }
            continue;
        }
        if in_links {
            let Some(item) = tr.strip_prefix("- ") else {
                return Err(Error::invalid_argument(
                    "gbrain_links",
                    "malformed indented gbrain_links item; expected '- <json>'",
                ));
            };
            let raw_s = parse_yaml_scalar_value(item);
            let val: Value = serde_json::from_str(&raw_s).map_err(|e| {
                Error::invalid_argument("gbrain_links", format!("invalid link entry: {e}"))
            })?;
            out.push(val);
        }
    }
    Ok(out)
}

fn read_jsonl(p: &Path) -> Result<Vec<Value>, Error> {
    let mut out = Vec::new();
    for (i, l) in fs::read_to_string(p)?.lines().enumerate() {
        if !l.trim().is_empty() {
            let v = serde_json::from_str(l.trim()).map_err(|e| {
                Error::invalid_argument("from-pglite", format!("JSONL line {}: {e}", i + 1))
            })?;
            out.push(v);
        }
    }
    Ok(out)
}

fn load_source(path: &Path) -> Result<(Vec<Value>, Vec<Value>, LoadStats), Error> {
    if path.is_dir() {
        let status_path = path.join(".gbrain-export-status");
        match fs::symlink_metadata(&status_path) {
            Ok(m) => {
                if m.file_type().is_symlink() || !m.file_type().is_file() {
                    return Err(Error::invalid_argument(
                        "from-pglite",
                        ".gbrain-export-status must be a regular file",
                    ));
                }
                let content = fs::read_to_string(&status_path)?;
                let last = content
                    .lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .map(str::trim);
                if last != Some("COMPLETE") {
                    return Err(Error::invalid_argument(
                        "from-pglite",
                        "incomplete gbrain export (.gbrain-export-status is not COMPLETE)",
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    let bp = if regular_file_if_present(path, "source bundle")? {
        Some(path.to_path_buf())
    } else if path.is_dir() && regular_file_if_present(&path.join("export.json"), "export.json")? {
        Some(path.join("export.json"))
    } else {
        None
    };
    if let Some(bp) = bp {
        if bp
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
        {
            return Ok((read_jsonl(&bp)?, Vec::new(), LoadStats::default()));
        }
        let v: Value = serde_json::from_str(&fs::read_to_string(&bp)?)
            .map_err(|e| Error::invalid_argument("from-pglite", format!("invalid JSON: {e}")))?;
        let pages = v
            .get("pages")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| Error::invalid_argument("from-pglite", "missing pages"))?;
        let links = match v.get("links") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => arr.clone(),
            Some(_) => return Err(Error::invalid_argument("links", "expected array")),
        };
        return Ok((pages, links, LoadStats::default()));
    }
    if path.is_dir() && regular_file_if_present(&path.join("pages.jsonl"), "pages.jsonl")? {
        let lp = path.join("links.jsonl");
        let links = if regular_file_if_present(&lp, "links.jsonl")? {
            read_jsonl(&lp)?
        } else {
            Vec::new()
        };
        return Ok((
            read_jsonl(&path.join("pages.jsonl"))?,
            links,
            LoadStats::default(),
        ));
    }
    if has_folder_access_rulebook(path)? {
        let msg = "Markdown export contains .gbrain/access folder rulebooks; export JSON bundle with resolved ACLs before migrating.";
        return Err(Error::capability_unsupported("folder_acl_migration", msg));
    }
    let mut mds = Vec::new();
    walk(path, path, &mut mds)?;
    mds.retain(|(_, p)| {
        p.extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
    });
    mds.sort();
    if !mds.is_empty() {
        let mut stats = LoadStats {
            from_markdown: true,
            ..LoadStats::default()
        };
        let mut pages = Vec::with_capacity(mds.len());
        for (rel, abs) in mds {
            let body = fs::read_to_string(&abs)?;
            let fm = parse_md_fm_scalars(&body);
            let lo = rel.to_lowercase();
            let fallback_slug = lo
                .strip_suffix(".markdown")
                .or_else(|| lo.strip_suffix(".md"))
                .unwrap_or(&lo);
            let source = match fm.get("source") {
                Some(raw_src) => {
                    if SourceNamespace::new(raw_src.clone()).is_ok() {
                        if !rel.starts_with(&format!("{raw_src}/")) {
                            stats.unanchored_source_pages += 1;
                        }
                        raw_src.clone()
                    } else {
                        stats.source_provenance_fallbacks += 1;
                        "migrated".into()
                    }
                }
                None => "migrated".into(),
            };
            let slug = fm
                .get("slug")
                .cloned()
                .unwrap_or_else(|| fallback_slug.to_owned());
            let title = fm
                .get("title")
                .cloned()
                .or_else(|| md_first_h1(&body))
                .unwrap_or_else(|| slug.clone());
            let page_type = fm.get("type").cloned().unwrap_or_else(|| "note".into());
            let effective_date_us = match fm.get("effective_date_us") {
                Some(raw) => raw.parse::<i64>().map_err(|_| {
                    Error::invalid_argument("effective_date_us", format!("invalid integer '{raw}'"))
                })?,
                None => ["date", "updated", "created"]
                    .into_iter()
                    .find_map(|key| fm.get(key).and_then(|d| parse_iso_date_us(d)))
                    .unwrap_or_else(|| {
                        stats.default_timestamp_fallbacks += 1;
                        DEFAULT_MD_TS_US
                    }),
            };
            let links = parse_md_fm_links(&body)?;
            pages.push(json!({
                "source": source,
                "slug": slug,
                "title": title,
                "page_type": page_type,
                "body": body,
                "effective_date_us": effective_date_us,
                "links": links
            }));
        }
        return Ok((pages, Vec::new(), stats));
    }
    Err(Error::invalid_argument(
        "from-pglite",
        "no export.json, pages.jsonl, or Markdown files found",
    ))
}

fn md_first_h1(body: &str) -> Option<String> {
    let prose = split_frontmatter(body).1;
    let mut fence: Option<(char, usize)> = None;
    for raw in prose.lines() {
        let trimmed = raw.trim_start();
        if let Some((fc, flen)) = fence {
            let run = trimmed.chars().take_while(|&c| c == fc).count();
            if run >= flen && trimmed[run..].trim().is_empty() {
                fence = None;
            }
            continue;
        }
        if let Some(fc) = trimmed.chars().next().filter(|&c| c == '`' || c == '~') {
            let run = trimmed.chars().take_while(|&c| c == fc).count();
            if run >= 3 && (fc != '`' || !trimmed[run..].contains('`')) {
                fence = Some((fc, run));
                continue;
            }
        }
        if let Some(t) = raw.strip_prefix("# ").map(str::trim)
            && !t.is_empty()
        {
            return Some(t.to_owned());
        }
    }
    None
}
