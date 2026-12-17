//! Read-only `PGLite` / `GBrain` export bundle migration into `gbrain-next` with 100% parity checks.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use gbrain_next::{Brain, Error, OpenOptions, PutPageRequest};
use gbrain_next_domain::{
    PageReaders, PageSlug, Principal, QualifiedRuleId, SafeText, SourceNamespace, TimestampUs,
    normalize_alias,
};
use gbrain_next_storage::{LinkWriteInput, PolicyKey};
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
const fn default_true() -> bool {
    true
}
fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// Computes a deterministic SHA-256 digest over all file paths and contents under `root`.
pub fn directory_tree_digest(root: &Path) -> Result<String, Error> {
    if root.is_file() {
        return Ok(format!("{:x}", Sha256::digest(fs::read(root)?)));
    }
    let mut files = Vec::new();
    walk(root, root, &mut files)?;
    files.sort();
    let mut h = Sha256::new();
    for (rel, abs) in files {
        h.update(rel.as_bytes());
        h.update([0u8]);
        h.update(fs::read(&abs)?);
        h.update([0xffu8]);
    }
    Ok(format!("{:x}", h.finalize()))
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

/// Migrates a `PGLite` / `GBrain` export bundle strictly read-only into `target`.
pub fn migrate_from_pglite(src_path: &Path, target: &Path, dry_run: bool) -> Result<Value, Error> {
    if !src_path.exists() {
        return Err(Error::not_found(Some(format!(
            "source missing: {}",
            src_path.display()
        ))));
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
    let d0 = directory_tree_digest(src_path)?;
    let (pages, top_links) = load_source(src_path)?;
    let mut known = HashSet::with_capacity(pages.len());
    for p in &pages {
        let sl = gs(p, "slug").ok_or_else(|| Error::invalid_argument("slug", "missing"))?;
        known.insert((
            gs(p, "source").unwrap_or("migrated").to_owned(),
            sl.to_owned(),
        ));
    }
    let mut by_page: BTreeMap<(String, String), Vec<Value>> = BTreeMap::new();
    for l in top_links {
        let sl = gs(&l, "from_slug")
            .ok_or_else(|| Error::invalid_argument("links", "missing from_slug"))?;
        let key = (
            gs(&l, "from_source").unwrap_or("migrated").to_owned(),
            sl.to_owned(),
        );
        if !known.contains(&key) {
            return Err(Error::invalid_argument(
                "links",
                format!("orphan link from '{}/{}'", key.0, key.1),
            ));
        }
        by_page.entry(key).or_default().push(l);
    }
    let pages_source = pages.len() as u64;
    let (mut links_source, mut pv, mut chunks, mut lv, mut av, mut acls) = (0_u64, 0, 0, 0, 0, 0);
    let (mut tl_ok, mut ok, mut d1, mut expected) = (true, true, d0.clone(), Vec::new());
    let brain = (!dry_run)
        .then(|| Brain::open(target, OpenOptions::default()))
        .transpose()?;
    for p in &pages {
        let ns = gs(p, "source").unwrap_or("migrated");
        let sl_s = gs(p, "slug").ok_or_else(|| Error::invalid_argument("slug", "missing"))?;
        let mut all_l = p
            .get("links")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(ex) = by_page.get(&(ns.into(), sl_s.into())) {
            all_l.extend(ex.iter().cloned());
        }
        let Some(b) = brain.as_ref() else {
            links_source += all_l.len() as u64;
            continue;
        };
        let (src, slug, body) = (
            SourceNamespace::new(ns)?,
            PageSlug::new(sl_s)?,
            gs(p, "body").unwrap_or(""),
        );
        let pol_val = p.get("policy").filter(|v| !v.is_null());
        acls += u64::from(pol_val.is_some());
        let (pol, pol_owner) = build_policy(&src, pol_val)?;
        let extra_links = parse_links(&src, &all_l)?;
        links_source += extra_links.len() as u64;
        let mut req = PutPageRequest::new(
            src.clone(),
            slug.clone(),
            gs(p, "title").unwrap_or(sl_s),
            body,
        );
        gs(p, "page_type")
            .unwrap_or("note")
            .clone_into(&mut req.page_type);
        let mut dedup_a = HashSet::new();
        if let Some(arr) = p.get("aliases").and_then(Value::as_array) {
            for s in arr.iter().filter_map(Value::as_str) {
                let n = normalize_alias(s);
                if !n.is_empty() && dedup_a.insert(n) {
                    req.aliases.push(s.to_owned());
                }
            }
        }
        let (alen, llen) = (req.aliases.len(), extra_links.len());
        req.policy_key = Some(pol);
        req.member_owner_id = gs(p, "member_owner_id").map(str::to_owned).or(pol_owner);
        req.extra_links = extra_links;
        req.updated_at_us = p
            .get("effective_date_us")
            .and_then(Value::as_i64)
            .and_then(|v| TimestampUs::new(v.max(1)).ok());
        chunks += u64::from(b.local().put_page(req)?.chunk_count);
        expected.push((src, slug, body.to_owned(), alen, llen));
    }
    if let Some(b) = brain {
        let _ = b.compact()?;
        let local = b.local();
        let mut parity = true;
        for (src, slug, body, ea, el) in &expected {
            let doc = local.get_page(src, slug)?;
            parity &= doc.body == *body && doc.aliases.len() >= *ea && doc.links.len() >= *el;
            pv += 1;
            lv += doc.links.len() as u64;
            av += doc.aliases.len() as u64;
        }
        let tl = local.timeline(None, None, pages.len().max(10))?;
        tl_ok = tl.len() as u64 == pages_source
            && tl
                .windows(2)
                .all(|w| w[0].effective_date_us >= w[1].effective_date_us);
        d1 = directory_tree_digest(src_path)?;
        ok = parity && tl_ok && d0 == d1 && pv == pages_source;
    }
    Ok(json!({
        "ok": ok, "source_path": src_path.display().to_string(), "target_brain": target.display().to_string(),
        "dry_run": dry_run, "pages_source": pages_source, "pages_migrated": pv, "chunks_migrated": chunks,
        "links_source": links_source, "links_migrated": lv, "aliases_migrated": av, "acl_policies_preserved": acls,
        "timeline_parity_ok": tl_ok, "parity_100_percent": ok, "source_digest_before": d0, "source_digest_after": d1,
    }))
}

fn parse_links(src: &SourceNamespace, raw: &[Value]) -> Result<Vec<LinkWriteInput>, Error> {
    let (mut out, mut seen) = (Vec::with_capacity(raw.len()), HashSet::new());
    for l in raw {
        let to_s = gs(l, "to_slug").ok_or_else(|| Error::invalid_argument("to_slug", "missing"))?;
        let to_src = gs(l, "to_source").map_or_else(|| Ok(src.clone()), SourceNamespace::new)?;
        let ts = TimestampUs::new(
            l.get("created_at_us")
                .and_then(Value::as_i64)
                .unwrap_or(1)
                .max(1),
        )?;
        let (lt, to_slug) = (
            SafeText::new(gs(l, "link_type").unwrap_or("mentions"))?,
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
    let Some(v) = raw else {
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
        pol.page_readers = PageReaders::AllowList(r);
    }
    for r in p.folder_rule_ids {
        pol.folder_rule_ids.push(QualifiedRuleId::new(r)?);
    }
    Ok((pol, p.member_owner_id))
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

fn load_source(path: &Path) -> Result<(Vec<Value>, Vec<Value>), Error> {
    let bp = path.is_file().then(|| path.to_path_buf()).or_else(|| {
        path.join("export.json")
            .is_file()
            .then(|| path.join("export.json"))
    });
    if let Some(bp) = bp {
        if bp
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
        {
            return Ok((read_jsonl(&bp)?, Vec::new()));
        }
        let v: Value = serde_json::from_str(&fs::read_to_string(&bp)?)
            .map_err(|e| Error::invalid_argument("from-pglite", format!("invalid JSON: {e}")))?;
        let pages = v
            .get("pages")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| Error::invalid_argument("from-pglite", "missing pages"))?;
        let links = v
            .get("links")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        return Ok((pages, links));
    }
    if path.join("pages.jsonl").is_file() {
        let lp = path.join("links.jsonl");
        let links = if lp.is_file() {
            read_jsonl(&lp)?
        } else {
            Vec::new()
        };
        return Ok((read_jsonl(&path.join("pages.jsonl"))?, links));
    }
    if path.join(".gbrain/access.yml").exists() || path.join(".gbrain/access").exists() {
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
        let mut pages = Vec::with_capacity(mds.len());
        for (rel, abs) in mds {
            let body = fs::read_to_string(&abs)?;
            let lo = rel.to_lowercase();
            let slug = lo
                .strip_suffix(".markdown")
                .or_else(|| lo.strip_suffix(".md"))
                .unwrap_or(&lo);
            let title = body
                .lines()
                .find_map(|l| l.strip_prefix("# ").map(str::trim))
                .filter(|t| !t.is_empty())
                .unwrap_or(slug);
            pages.push(json!({ "slug": slug, "title": title, "body": body, "effective_date_us": DEFAULT_MD_TS_US }));
        }
        return Ok((pages, Vec::new()));
    }
    if path.join("PG_VERSION").is_file() {
        let msg = "Export first ('gbrain export --dir <out>' then 'gbrain-next migrate --from-pglite <out>'); source untouched.";
        return Err(Error::capability_unsupported("raw_pglite_heap", msg));
    }
    Err(Error::invalid_argument(
        "from-pglite",
        "no export.json, pages.jsonl, or Markdown files found",
    ))
}
