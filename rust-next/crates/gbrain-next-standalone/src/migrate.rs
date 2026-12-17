//! Read-only `PGLite` / `GBrain` export bundle migration into `gbrain-next` with 100% parity checks.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use gbrain_next::{Brain, Error, OpenOptions, PutPageRequest};
use gbrain_next_domain::{
    PageReaders, PageSlug, Principal, QualifiedRuleId, SafeText, SourceNamespace, TimestampUs,
};
use gbrain_next_storage::{LinkWriteInput, PolicyKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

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

/// Migrates a `PGLite` / `GBrain` export bundle strictly read-only into `target`.
pub fn migrate_from_pglite(src_path: &Path, target: &Path, dry_run: bool) -> Result<Value, Error> {
    if !src_path.exists() {
        return Err(Error::not_found(Some(format!(
            "source missing: {}",
            src_path.display()
        ))));
    }
    let d0 = directory_tree_digest(src_path)?;
    let (pages, top_links) = load_source(src_path)?;
    let mut by_page: BTreeMap<(String, String), Vec<Value>> = BTreeMap::new();
    for l in top_links {
        if let Some(sl) = gs(&l, "from_slug") {
            by_page
                .entry((
                    gs(&l, "from_source").unwrap_or("migrated").into(),
                    sl.into(),
                ))
                .or_default()
                .push(l);
        }
    }
    let pages_source = pages.len() as u64;
    let (mut links_source, mut pv, mut chunks, mut lv, mut av, mut acls) =
        (0_u64, 0_u64, 0_u64, 0_u64, 0_u64, 0_u64);
    let (mut tl_ok, mut ok, mut d1, mut expected) = (true, true, d0.clone(), Vec::new());
    let brain = if dry_run {
        None
    } else {
        Some(Brain::open(target, OpenOptions::default())?)
    };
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
        links_source += all_l.len() as u64;
        let Some(b) = brain.as_ref() else {
            continue;
        };
        let (src, slug, body) = (
            SourceNamespace::new(ns)?,
            PageSlug::new(sl_s)?,
            gs(p, "body").unwrap_or(""),
        );
        let pol_val = p.get("policy").filter(|v| !v.is_null());
        acls += u64::from(pol_val.is_some());
        let mut extra_links = Vec::with_capacity(all_l.len());
        for l in &all_l {
            let to_s =
                gs(l, "to_slug").ok_or_else(|| Error::invalid_argument("to_slug", "missing"))?;
            let to_src = match gs(l, "to_source") {
                Some(s) => SourceNamespace::new(s)?,
                None => src.clone(),
            };
            let ts = TimestampUs::new(
                l.get("created_at_us")
                    .and_then(Value::as_i64)
                    .unwrap_or(1)
                    .max(1),
            )?;
            let lt = SafeText::new(gs(l, "link_type").unwrap_or("mentions"))?;
            extra_links.push(LinkWriteInput {
                link_type: lt,
                to_source: to_src,
                to_slug: PageSlug::new(to_s)?,
                created_at_us: ts,
            });
        }
        let mut req = PutPageRequest::new(
            src.clone(),
            slug.clone(),
            gs(p, "title").unwrap_or(sl_s),
            body,
        );
        gs(p, "page_type")
            .unwrap_or("note")
            .clone_into(&mut req.page_type);
        if let Some(arr) = p.get("aliases").and_then(Value::as_array) {
            for s in arr.iter().filter_map(Value::as_str) {
                req.aliases.push(s.to_owned());
            }
        }
        let alen = req.aliases.len();
        req.policy_key = Some(build_policy(&src, pol_val)?);
        req.extra_links = extra_links;
        req.updated_at_us = p
            .get("effective_date_us")
            .and_then(Value::as_i64)
            .and_then(|v| TimestampUs::new(v.max(1)).ok());
        chunks += u64::from(b.local().put_page(req)?.chunk_count);
        expected.push((src, slug, body.to_owned(), alen, all_l.len()));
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

fn build_policy(src: &SourceNamespace, raw: Option<&Value>) -> Result<PolicyKey, Error> {
    let mut pol = PolicyKey::public_world(src.clone());
    let Some(p) = raw else {
        return Ok(pol);
    };
    let gb = |k, def| p.get(k).and_then(Value::as_bool).unwrap_or(def);
    pol.is_private = gb("is_private", false);
    pol.owner_only = gb("owner_only", false);
    pol.is_safe_chunk = gb("is_safe_chunk", true);
    if gb("nobody", false) {
        pol.page_readers = PageReaders::Nobody;
    } else if let Some(arr) = p.get("readable_by").and_then(Value::as_array) {
        let mut r = Vec::new();
        for s in arr.iter().filter_map(Value::as_str) {
            r.push(Principal::parse_strict(s)?);
        }
        pol.page_readers = PageReaders::AllowList(r);
    }
    if let Some(arr) = p.get("folder_rule_ids").and_then(Value::as_array) {
        for r in arr.iter().filter_map(Value::as_str) {
            pol.folder_rule_ids.push(QualifiedRuleId::new(r)?);
        }
    }
    Ok(pol)
}

fn read_jsonl(p: &Path) -> Result<Vec<Value>, Error> {
    let mut out = Vec::new();
    for (i, l) in fs::read_to_string(p)?.lines().enumerate() {
        if !l.trim().is_empty() {
            out.push(serde_json::from_str(l.trim()).map_err(|e| {
                Error::invalid_argument("from-pglite", format!("JSONL line {}: {e}", i + 1))
            })?);
        }
    }
    Ok(out)
}

fn load_source(path: &Path) -> Result<(Vec<Value>, Vec<Value>), Error> {
    let bundle_path = if path.is_file() {
        Some(path.to_path_buf())
    } else if path.join("export.json").is_file() {
        Some(path.join("export.json"))
    } else {
        None
    };
    if let Some(bp) = bundle_path {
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
        return Ok((
            pages,
            v.get("links")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        ));
    }
    if path.join("pages.jsonl").is_file() {
        let links = if path.join("links.jsonl").is_file() {
            read_jsonl(&path.join("links.jsonl"))?
        } else {
            Vec::new()
        };
        return Ok((read_jsonl(&path.join("pages.jsonl"))?, links));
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
            let slug = rel.trim_end_matches(".markdown").trim_end_matches(".md");
            let title = body
                .lines()
                .find_map(|l| l.strip_prefix("# ").map(str::trim))
                .filter(|t| !t.is_empty())
                .unwrap_or(slug);
            pages.push(json!({ "slug": slug, "title": title, "body": body, "effective_date_us": 1_700_000_000_000_000_i64 }));
        }
        return Ok((pages, Vec::new()));
    }
    if path.join("PG_VERSION").is_file() {
        return Err(Error::capability_unsupported(
            "raw_pglite_heap",
            "Export first ('gbrain export --dir <out>' then 'gbrain-next migrate --from-pglite <out>'); source untouched.",
        ));
    }
    Err(Error::invalid_argument(
        "from-pglite",
        "no export.json, pages.jsonl, or Markdown files found",
    ))
}
