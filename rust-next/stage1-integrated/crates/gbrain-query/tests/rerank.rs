//! A reranker can only change the order, and what the caller can't read never reaches it.

use gbrain_query::brain::Brain;
use gbrain_query::rerank::Model;
use gbrain_query::{Answer, Ask};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Member, Page, Settings, Source};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct Test(Brain, PathBuf);

impl Drop for Test {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.1);
    }
}

fn brain(name: &str, hidden: bool) -> Test {
    let dir = std::env::temp_dir().join(format!("gbrain-rerank-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let brain = Brain::create(&dir, &[].into()).unwrap();
    let save = |change: &Change| drop(brain.save(change, &[].into()).unwrap());
    save(&Change::PutSource(Source { id: "s".into(), ..Source::default() }));
    save(&Change::PutMember(Member { id: "alice".into(), ..Member::default() }));
    save(&Change::PutSettings(Settings { owner: "bob".into() }));
    let put = |slug: String, text: String| {
        let frontmatter = if slug.starts_with("private/") { json!({ "visibility": "private" }) } else { json!({}) };
        save(&Change::PutPage {
            page: Page { frontmatter, source: "s".into(), slug, kind: "note".into(), title: "Note".into(), content_hash: "h".into(), revision: "r".into(), ..Page::default() },
            body: Body { truth: text.clone(), timeline: String::new() },
            chunks: vec![Chunk { text, ..Chunk::default() }],
            links: vec![],
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01T00:00:00Z".into(),
        });
    };
    for i in 0..30 {
        if hidden {
            put(format!("private/n-{i}"), format!("The kettle kettle secret {i}"));
        }
        put(format!("notes/n-{i:02}"), format!("The kettle number {i} whistles{}", " softly".repeat(i)));
    }
    Test(brain, dir)
}

/// A stand-in for the model's server: answers each request with what `reply` makes of the texts.
fn server(reply: impl Fn(&[Value]) -> Option<String> + Send + 'static) -> (Model, Arc<Mutex<Vec<Vec<Value>>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let model = Model { url: format!("http://{}/v1/rerank", listener.local_addr().unwrap()), name: "tiny".into(), wait_ms: 1500 };
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut got = Vec::new();
            let body = loop {
                let mut part = [0; 4096];
                let n = stream.read(&mut part).unwrap();
                got.extend(&part[..n]);
                let text = String::from_utf8_lossy(&got).into_owned();
                let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                assert!(head.starts_with("POST /v1/rerank HTTP/1.0"), "{head}");
                let length: usize = head.lines().find_map(|l| l.strip_prefix("Content-Length: ")).unwrap().parse().unwrap();
                if body.len() == length {
                    break serde_json::from_str::<Value>(body).unwrap();
                }
            };
            assert_eq!((&body["model"], &body["query"]), (&json!("tiny"), &json!("kettle")));
            let texts = body["documents"].as_array().unwrap().clone();
            log.lock().unwrap().push(texts.clone());
            match reply(&texts) {
                Some(reply) => drop(stream.write_all(reply.as_bytes())),
                None => thread::sleep(Duration::from_secs(3)),
            }
        }
    });
    (model, seen)
}

/// The later in the list, the better.
fn backwards(texts: &[Value]) -> Option<String> {
    let results: Vec<Value> = (0..texts.len()).map(|i| json!({ "index": i, "relevance_score": i })).collect();
    Some(format!("HTTP/1.1 200 OK\r\n\r\n{}", json!({ "results": results })))
}

fn ask(t: &Test, rerank: Option<Model>, limit: usize) -> Answer {
    let ask = Ask { text: "kettle".into(), mode: gbrain_query::Mode::Keyword, limit, rerank, ..Ask::default() };
    t.0.search().query(&Caller::member("alice"), &ask).unwrap()
}

fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}

#[test]
fn the_first_25_change_places_and_nothing_else_does() {
    let t = brain("order", false);
    let (model, seen) = server(backwards);
    let (plain, better) = (ask(&t, None, 40), ask(&t, Some(model.clone()), 40));
    assert_eq!((plain.rerank.state, better.rerank.state, better.finished), ("off", "done", true));
    let mut want = slugs(&plain);
    want[..25].reverse();
    assert_eq!(slugs(&better), want);
    assert!(better.results.is_sorted_by(|a, b| a.score >= b.score));
    // What is shown first comes from all 25, however few are asked for.
    assert_eq!(slugs(&ask(&t, Some(model), 3)), want[..3]);
    assert!(seen.lock().unwrap().iter().all(|texts| texts.len() == 25));
}

#[test]
fn paging_shows_every_page_once() {
    let t = brain("paging", false);
    let (model, _) = server(backwards);
    let mut found = Vec::new();
    for offset in [0, 10, 20, 30] {
        let ask = Ask { text: "kettle".into(), mode: gbrain_query::Mode::Keyword, limit: 10, offset, rerank: Some(model.clone()), ..Ask::default() };
        found.extend(slugs(&t.0.search().query(&Caller::member("alice"), &ask).unwrap()).into_iter().map(String::from));
    }
    let all = ask(&t, Some(model), 40);
    assert_eq!(found, slugs(&all));
    found.sort_unstable();
    found.dedup();
    assert_eq!(found.len(), 30);
}

#[test]
fn a_reranker_never_sees_or_shows_what_the_caller_cannot_read() {
    let (alone, among) = (brain("alone", false), brain("among", true));
    let (model, seen) = server(backwards);
    let show = |t: &Test| serde_json::to_string_pretty(&ask(t, Some(model.clone()), 10)).unwrap();
    assert_eq!(show(&alone), show(&among));
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0], seen[1]);
    assert!(!format!("{seen:?}").contains("secret"));
}

#[test]
fn any_trouble_with_the_reranker_leaves_the_order_and_says_so() {
    let t = brain("trouble", false);
    let plain = ask(&t, None, 10);
    let gone = Model { url: "http://127.0.0.1:9/v1/rerank".into(), name: "tiny".into(), wait_ms: 500 };
    let mut bad = vec![(gone, "unreachable")];
    for (reply, why) in [
        (Some("HTTP/1.1 500 Oops\r\n\r\n{}"), "provider_error"),
        (Some("HTTP/1.1 200 OK\r\n\r\nnot json"), "malformed_shape"),
        (Some("HTTP/1.1 200 OK\r\n\r\n{\"results\":[]}"), "malformed_shape"),
        (Some("HTTP/1.1 200 OK\r\n\r\n{\"results\":[{\"index\":99,\"relevance_score\":1}]}"), "malformed_shape"),
        (None, "timeout"),
    ] {
        bad.push((server(move |_| reply.map(String::from)).0, why));
    }
    for (model, why) in bad {
        let a = ask(&t, Some(model), 10);
        assert_eq!((slugs(&a), a.rerank.state, a.rerank.why), (slugs(&plain), "kept", Some(why)));
        assert!(a.degraded.iter().any(|d| d.stage == "rerank_failed" && d.reason == why));
        assert!(a.finished);
    }
}

#[test]
fn the_reranker_may_run_on_any_machine_the_owner_names() {
    let t = brain("away", false);
    let asked = |url: &str| {
        let model = Model { url: url.into(), name: "tiny".into(), wait_ms: 100 };
        t.0.search().query(&Caller::member("alice"), &Ask { text: "kettle".into(), mode: gbrain_query::Mode::Keyword, limit: 5, rerank: Some(model), ..Ask::default() })
    };
    // Nobody answers at this address, so the order is kept. The question isn't refused.
    assert_eq!(asked("http://192.0.2.1:80/rerank").unwrap().rerank.state, "kept");
    for url in ["https://127.0.0.1:1/rerank", "http://127.0.0.1/rerank", "http://127.0.0.1:1/a b"] {
        assert!(asked(url).is_err(), "{url}");
    }
}
