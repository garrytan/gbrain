//! The program: load a file, ask over the socket, restart, stop.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");
const COLUMNS: &str = r#"{"model_4":4}"#;

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn folder(name: &str) -> Folder {
    let dir = std::env::temp_dir().join(format!("gbrain-engine-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Folder(dir)
}

fn page(slug: &str, text: &str, readers: Value, hash: Option<&str>) -> Value {
    json!({
        "change": { "PutPage": {
            "page": { "source": "s", "slug": slug, "kind": "note", "title": slug, "content_hash": text, "revision": text,
                      "frontmatter": if readers.is_null() { json!({}) } else { json!({ "readable_by": readers }) } },
            "body": { "truth": text, "timeline": "" }, "chunks": [{ "text": text }],
            "links": [], "entries": [], "expected_revision": null, "at": "2026-01-01T00:00:00Z" } },
        "embedded": [hash],
    })
}

fn lines(path: &Path, lines: &[Value]) {
    let text: Vec<String> = lines.iter().map(Value::to_string).collect();
    std::fs::write(path, text.join("\n") + "\n").unwrap();
}

fn load(dir: &Path, changes: &[Value]) -> std::process::Output {
    let (c, v) = (dir.join("changes.jsonl"), dir.join("vectors.jsonl"));
    lines(&c, changes);
    lines(
        &v,
        &[
            json!({ "sha256": "one", "text": "ignored", "tokens": 1, "vector": [1.0, 0.0, 0.0, 0.0] }),
            json!({ "sha256": "two", "vector": [0.0, 1.0, 0.0, 0.0] }),
        ],
    );
    let brain = dir.join("brain");
    if !brain.exists() {
        let made = Command::new(PROGRAM)
            .arg("create")
            .arg(&brain)
            .args(["--columns", COLUMNS])
            .status();
        assert!(made.unwrap().success());
    }
    Command::new(PROGRAM)
        .arg("load")
        .arg(dir.join("brain"))
        .arg("--changes")
        .arg(c)
        .arg("--vectors")
        .arg(v)
        .output()
        .unwrap()
}

/// Stops with the test, whatever became of it.
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn serve(dir: &Path) -> (Running, UnixStream) {
    let mut child = Command::new(PROGRAM)
        .arg("serve")
        .arg(dir.join("brain"))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert!(ready.contains("ready"), "{ready}");
    (
        Running(child),
        UnixStream::connect(dir.join("brain/engine.sock")).unwrap(),
    )
}

fn ask(socket: &UnixStream, request: &Value) -> Value {
    let mut out = socket;
    out.write_all(format!("{request}\n").as_bytes()).unwrap();
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

fn slugs(reply: &Value) -> Vec<&str> {
    let rows = reply["answer"]["results"]
        .as_array()
        .unwrap_or_else(|| panic!("{reply}"));
    rows.iter()
        .map(|r| r["citation"]["slug"].as_str().unwrap())
        .collect()
}

#[test]
fn a_loaded_brain_answers_each_caller_and_keeps_its_embeddings_over_a_restart() {
    let dir = folder("answers");
    let done = load(
        &dir.0,
        &[
            json!({ "change": { "PutMember": { "id": "alice" } } }),
            json!({ "change": { "PutMember": { "id": "bob" } } }),
            page("open", "The kettle whistles", Value::Null, Some("one")),
            page(
                "hers",
                "Something else entirely",
                json!(["alice"]),
                Some("one"),
            ),
        ],
    );
    assert!(
        done.status.success(),
        "{}",
        String::from_utf8_lossy(&done.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&done.stdout).unwrap(),
        json!({ "changes": 4, "chunks_embedded": 2, "chunks_without_embedding": 0 })
    );

    let query = |caller: Value| json!({ "op": "query", "caller": caller, "ask": { "text": "kettle", "vector": [1.0, 0.0, 0.0, 0.0], "column": "model_4", "limit": 5 } });
    for _ in 0..2 {
        let (mut child, socket) = serve(&dir.0);
        assert_eq!(
            std::fs::metadata(dir.0.join("brain/engine.sock"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let all = ask(&socket, &query(json!({ "local": true })));
        assert_eq!(slugs(&all), ["open", "hers"]);
        assert_eq!(
            (&all["answer"]["mode"], &all["answer"]["complete"]),
            (&json!("hybrid"), &json!(true))
        );
        assert_eq!(
            slugs(&ask(&socket, &query(json!({ "member": "alice" })))),
            ["open", "hers"]
        );
        assert_eq!(
            slugs(&ask(&socket, &query(json!({ "member": "bob" })))),
            ["open"]
        );
        let nobody = ask(&socket, &query(json!({})));
        assert_eq!(slugs(&nobody), ["open"]);
        let unknown = ask(&socket, &query(json!({ "member": "nobody-we-know" })));
        assert!(slugs(&unknown).is_empty());
        // A member can't also be the local command line.
        assert_eq!(
            slugs(&ask(
                &socket,
                &query(json!({ "local": true, "member": "bob" }))
            )),
            ["open"]
        );
        ask(&socket, &json!({ "op": "stop" }));
        assert!(child.0.wait().unwrap().success());
        assert!(!dir.0.join("brain/engine.sock").exists());
    }
}

#[test]
fn a_request_it_does_not_know_is_refused_by_name() {
    let dir = folder("refusals");
    assert!(
        load(
            &dir.0,
            &[page("open", "The kettle whistles", Value::Null, None)]
        )
        .status
        .success()
    );
    let (mut child, socket) = serve(&dir.0);
    for (request, named) in [
        (
            json!({ "op": "query", "ask": { "text": "kettle", "limit": 5, "rerank": true } }),
            "rerank",
        ),
        (
            json!({ "op": "query", "caller": { "owner": true }, "ask": { "text": "kettle", "limit": 5 } }),
            "owner",
        ),
        (json!({ "op": "forget" }), "forget"),
    ] {
        let reply = ask(&socket, &request);
        assert_eq!(reply["error"]["code"], "bad_request");
        assert!(
            reply["error"]["message"].as_str().unwrap().contains(named),
            "{reply}"
        );
    }
    ask(&socket, &json!({ "op": "stop" }));
    child.0.wait().unwrap();
}

#[test]
fn a_load_stops_at_a_missing_embedding_and_a_brain_has_one_engine() {
    let dir = folder("load");
    let failed = load(
        &dir.0,
        &[page(
            "open",
            "The kettle whistles",
            Value::Null,
            Some("three"),
        )],
    );
    assert!(!failed.status.success());
    assert!(String::from_utf8_lossy(&failed.stderr).contains("no embedding three"));
    let (mut child, socket) = serve(&dir.0);
    let second = Command::new(PROGRAM)
        .arg("serve")
        .arg(dir.0.join("brain"))
        .output()
        .unwrap();
    assert_eq!(second.status.code(), Some(75));
    assert!(String::from_utf8_lossy(&second.stderr).contains("brain_in_use"));
    // The second one left the first one's socket alone.
    let again = UnixStream::connect(dir.0.join("brain/engine.sock")).unwrap();
    assert_eq!(
        ask(&again, &json!({ "op": "status" }))["status"]["pages_indexed"],
        0
    );
    // A load goes through it.
    let page = page("open", "The kettle whistles", Value::Null, Some("two"));
    assert!(load(&dir.0, &[page]).status.success());
    let status = &ask(&again, &json!({ "op": "status" }))["status"];
    assert_eq!(
        (
            &status["pages_indexed"],
            &status["columns"]["model_4"]["vectors"]
        ),
        (&json!(1), &json!(1))
    );
    let purge = json!({ "purge": { "source": "s", "slug": "open" } });
    assert!(load(&dir.0, std::slice::from_ref(&purge)).status.success());
    let status = &ask(&again, &json!({ "op": "status" }))["status"];
    assert_eq!(
        (
            &status["pages_indexed"],
            &status["columns"]["model_4"]["vectors"]
        ),
        (&json!(0), &json!(0))
    );
    assert!(!load(&dir.0, &[purge]).status.success());
    ask(&socket, &json!({ "op": "stop" }));
    child.0.wait().unwrap();
}

#[test]
fn an_engine_leaves_a_socket_that_is_not_its_own() {
    let dir = folder("moved");
    let alice = json!({ "change": { "PutMember": { "id": "alice" } } });
    assert!(load(&dir.0, std::slice::from_ref(&alice)).status.success());
    let (mut old, to_old) = serve(&dir.0);
    std::fs::rename(dir.0.join("brain"), dir.0.join("away")).unwrap();
    assert!(load(&dir.0, std::slice::from_ref(&alice)).status.success());
    let (_new, to_new) = serve(&dir.0);
    ask(&to_old, &json!({ "op": "stop" }));
    old.0.wait().unwrap();
    assert!(dir.0.join("brain/engine.sock").exists());
    assert!(ask(&to_new, &json!({ "op": "status" }))["status"].is_object());
}
