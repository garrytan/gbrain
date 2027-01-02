//! The program with a brain that follows Git, killed again and again while several save through its socket.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run(program: &str, dir: &Path, args: &[&str]) -> String {
    let out = Command::new(program).current_dir(dir).args(args).output().unwrap();
    assert!(out.status.success(), "{program} {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

/// Ends with the test, whatever became of it.
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn serve(dir: &Path) -> Running {
    let mut child = Command::new(PROGRAM).arg("serve").arg(dir.join("brain")).stdout(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    assert!(ready.contains("ready"), "{ready}");
    Running(child)
}

/// `None` if the program was killed before it answered.
fn ask(dir: &Path, request: &Value) -> Option<Value> {
    let mut socket = UnixStream::connect(dir.join("brain/engine.sock")).ok()?;
    socket.write_all(format!("{request}\n").as_bytes()).ok()?;
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).ok()?;
    serde_json::from_str(&line).ok()
}
fn command(member: &str, name: &str, params: &Value) -> Value {
    json!({ "op": "do", "caller": { "member": member }, "key": { "name": "laptop", "source": "team" }, "name": name, "params": params })
}
/// Asks until there is an answer, as `gbrain` does, with the same request each time.
fn answer(dir: &Path, member: &str, name: &str, params: &Value) -> Value {
    loop {
        if let Some(said) = ask(dir, &command(member, name, params)) {
            return said;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn every_confirmed_save_is_there_once_though_the_program_is_killed() {
    const WHO: [&str; 4] = ["alice", "bob", "carol", "dora"];
    /// Everybody goes on until it was killed so often.
    const KILLS: usize = 25;
    let d = Folder(std::env::temp_dir().join(format!("gbrain-saving-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    let (dir, repo) = (&d.0, d.0.join("team"));
    std::fs::create_dir_all(&repo).unwrap();
    run("git", &repo, &["init", "-q", "-b", "main", "."]);
    std::fs::write(dir.join("sources.json"), json!([{ "source": "team", "root": repo, "branch": "main" }]).to_string()).unwrap();
    let changes = WHO.map(|id| json!({ "change": { "PutMember": { "id": id, "email": format!("{id}@example.com") } } }).to_string());
    let team = json!({ "change": { "PutSource": { "id": "team" } } });
    std::fs::write(dir.join("changes.jsonl"), format!("{team}\n{}\n", changes.join("\n"))).unwrap();
    std::fs::write(dir.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, dir, &["create", "brain", "--columns", r#"{"m":2}"#, "--sources", "sources.json"]);
    run(PROGRAM, dir, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);

    let mut child = Some(serve(dir));
    let made = answer(dir, "alice", "put_page", &json!({ "slug": "diary", "content": "start\n", "request_id": "start" }));
    assert_eq!(made["answer"]["status"], "created_or_updated", "{made}");
    let (conflicts, kills) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let made = std::thread::scope(|threads| {
        let (conflicts, kills) = (&conflicts, &kills);
        let all = WHO.map(|who| {
            threads.spawn(move || {
                let mut n = 0;
                while kills.load(SeqCst) < KILLS {
                    // All add to one page, each to the newest text he has read.
                    loop {
                        let page = answer(dir, who, "get_page", &json!({ "slug": "diary" }));
                        let edit = json!({ "slug": "diary", "request_id": format!("edit {n} of {}", page["answer"]["revision"]), "expected_revision": page["answer"]["revision"],
                            "edits": [{ "old_text": "start\n", "new_text": format!("start\n{who} {n}.\n") }] });
                        let said = answer(dir, who, "edit_page", &edit);
                        if said["refused"]["code"] != "revision_conflict" {
                            assert_eq!(said["answer"]["status"], "created_or_updated", "{said}");
                            break;
                        }
                        conflicts.fetch_add(1, SeqCst);
                    }
                    let fact = json!({ "fact": format!("{who} saw {n}."), "provenance": "chat", "share": true, "request_id": format!("fact {n}") });
                    let said = answer(dir, who, "remember", &fact);
                    assert_eq!(said["answer"]["status"], "inserted", "{said}");
                    // What he was told is there for everybody.
                    let seen = answer(dir, "alice", "get_page", &json!({ "slug": "memory/unattributed", "include_content": true }));
                    assert!(seen["answer"]["content"].as_str().unwrap().contains(&format!("| {who} saw {n}. |")));
                    n += 1;
                }
                n
            })
        });
        while !all.iter().all(|t| t.is_finished()) {
            std::thread::sleep(Duration::from_millis(40 + kills.load(SeqCst) as u64 * 7919 % 700));
            drop(child.take());
            kills.fetch_add(1, SeqCst);
            // A Git that was killed leaves its lock for a person to remove.
            let _ = std::fs::remove_file(repo.join(".git/index.lock"));
            child = Some(serve(dir));
        }
        all.map(|t| t.join().unwrap())
    });
    assert!(made.iter().all(|n| *n > 5), "{made:?}");

    let last = answer(dir, "dora", "remember", &json!({ "fact": "the last one", "provenance": "chat", "share": true, "request_id": "last" }));
    let until = Instant::now() + Duration::from_secs(30);
    while answer(dir, "dora", "get_write_request", &json!({ "request_id": "last" }))["answer"]["persistence"]["git_state"] != "committed" {
        assert!(Instant::now() < until, "{last}");
        std::thread::sleep(Duration::from_millis(100));
    }
    for (file, text) in [("diary.md", ["", "", "."]), ("memory/unattributed.md", ["| ", "saw ", ". |"])] {
        let there = run("git", &repo, &["show", &format!("main:{file}")]);
        assert_eq!(there, std::fs::read_to_string(repo.join(file)).unwrap());
        for (who, made) in WHO.iter().zip(made) {
            for n in 0..made {
                let one = format!("{}{who} {}{n}{}", text[0], text[1], text[2]);
                assert_eq!(there.lines().filter(|l| l.contains(&one)).count(), 1, "{one}: {there}");
            }
        }
    }
    let found = ask(dir, &json!({ "op": "query", "caller": { "member": "bob" }, "ask": { "text": "the last one", "limit": 5 } })).unwrap();
    assert_eq!(found["answer"]["results"][0]["citation"]["slug"], "memory/unattributed", "{found}");
    drop(child);
    println!("{made:?} saves, {} edits made again on a newer text", conflicts.load(SeqCst));
}
