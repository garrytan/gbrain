//! The reader gets from a file what today's `GBrain` gets from it. `tests/record-today.ts` recorded that, and says where the two mean to differ.

use gbrain_pages::Files;
use gbrain_records::files::{Pages, Text};
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn day(text: &str) -> &str {
    text.get(..10).unwrap_or(text)
}
/// In the form of the recording. A link to a page that isn't there is left out.
fn as_recorded(t: &Text, pages: &BTreeSet<String>) -> Value {
    let c = &t.content;
    let row = |kept: &Value| kept["row_num"].clone();
    // One digit more than a number of this size can tell apart would differ.
    let number = |n: f32| json!((f64::from(n) * 1e6).round() / 1e6);
    let mut links = BTreeSet::new();
    for (to, l) in &c.links {
        if !matches!(&*l.source, "markdown" | "frontmatter") {
            links.insert(json!([to, l.kind, l.source, l.start, l.end, l.context]).to_string());
        } else if pages.contains(to) {
            links.insert(json!([to, l.kind, l.source]).to_string());
        }
    }
    let links: Vec<Value> = links
        .iter()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    json!({
        "slug": c.page.slug,
        "type": c.page.kind,
        "title": c.page.title,
        "trust": c.page.trust,
        "frontmatter": c.page.frontmatter,
        "truth": c.body.truth,
        "timeline": c.body.timeline,
        "passages": c.chunks.iter().map(|c| json!([c.source, c.text])).collect::<Vec<_>>(),
        "facts": c.facts.iter().map(|(f, about)| json!([row(&f.kept), f.text, f.kind, f.visibility, number(f.confidence), day(&f.valid_from), about])).collect::<Vec<_>>(),
        "believed": c.facts.iter().filter(|(f, _)| f.expired_at.is_empty()).map(|(f, _)| row(&f.kept)).collect::<Vec<_>>(),
        "takes": c.takes.iter().flatten().map(|t| json!([row(&t.kept), t.claim, t.kind, t.holder, number(t.weight), t.active, t.since, t.until])).collect::<Vec<_>>(),
        "entries": c.entries.iter().map(|e| json!([e.date, e.source, e.summary, e.detail])).collect::<Vec<_>>(),
        "links": links,
    })
}
/// Without the lines of a facts table: today a passage has them in another form, or none of them if one can't be read.
fn passages(v: &Value) -> Value {
    let line =
        |l: &&str| !l.is_empty() && !l.starts_with('|') && !l.starts_with("<!--- gbrain:facts:");
    let one = |c: &Value| {
        let text = c[1].as_str().unwrap();
        let text = if text.contains("## Facts") || text.contains("gbrain:facts:") {
            text.lines().filter(line).collect::<Vec<_>>().join("\n")
        } else {
            text.into()
        };
        json!([c[0], text])
    };
    v.as_array().unwrap().iter().map(one).collect()
}
/// `1` and `1.0` are the same number.
fn plain(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(a) => a.iter().map(plain).collect(),
        Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), plain(v))).collect(),
        // Neither has a name for "about nobody" but its own.
        Value::Null => json!(""),
        v => v.clone(),
    }
}

#[test]
fn a_page_is_read_as_today() {
    let all: Vec<Value> = serde_json::from_str(include_str!("today.json")).unwrap();
    let read = |p: &Value| {
        let path = p["path"].as_str().unwrap();
        let bytes = p["text"].as_str().unwrap().as_bytes();
        Files.slug(path).map(|_| Files.read("s", path, bytes))
    };
    let slug = |p: &Value| match read(p) {
        Some(Ok(Some(t))) => Some(t.content.page.slug),
        _ => None,
    };
    let pages: BTreeSet<String> = all.iter().filter_map(slug).collect();
    let mut wrong = Vec::new();
    for p in &all {
        let is = match read(p) {
            None | Some(Ok(None)) => json!("no page"),
            Some(Err(_)) => json!("held"),
            Some(Ok(Some(t))) => as_recorded(&t, &pages),
        };
        let (is, was) = (plain(&is), plain(&p["today"]));
        if let (Some(is), Some(was)) = (is.as_object(), was.as_object()) {
            let same = |k: &str, v: &Value| {
                was[k] == *v || k == "passages" && passages(&was[k]) == passages(v)
            };
            for (k, v) in is.iter().filter(|(k, v)| !same(k, v)) {
                wrong.push(format!("{} {k}:\n  {v}\n  today: {}", p["path"], was[k]));
            }
        } else if is != was {
            wrong.push(format!("{}: {is}\n  today: {was}", p["path"]));
        }
    }
    assert!(all.len() > 25);
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
