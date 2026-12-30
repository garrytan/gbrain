//! The disk gets full while several save through the program's socket, and has room again later. No save that was confirmed may be gone, none may be in
//! Git twice or by half, and everything goes on by itself once there is room.
//!
//! It mounts, so it needs Linux and `sudo` without a password: `GBRAIN_POWER=1 cargo test --release -p gbrain-query --test full_disk`.
#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");
const WHO: [&str; 4] = ["alice", "bob", "carol", "dora"];

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = Command::new("sudo").args(["-n", "umount", "-l"]).arg(self.0.join("disk")).output();
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Ends the others too when one fails.
struct Ends<'a>(&'a AtomicBool);
impl Drop for Ends<'_> {
    fn drop(&mut self) {
        self.0.store(true, SeqCst);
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

/// What it said instead, if it didn't start.
fn serve(disk: &Path) -> Result<Running, String> {
    let mut child = Command::new(PROGRAM).arg("serve").arg(disk.join("brain")).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    if ready.contains("ready") {
        let said = child.stderr.take().unwrap();
        std::thread::spawn(move || BufReader::new(said).lines().map_while(Result::ok).for_each(|l| eprintln!("program: {l}")));
        return Ok(Running(child));
    }
    let out = child.wait_with_output().unwrap();
    Err(format!("{ready}{}", String::from_utf8_lossy(&out.stderr)))
}

fn ask(disk: &Path, member: &str, name: &str, params: &Value) -> Option<Value> {
    send(disk, &json!({ "op": "do", "caller": { "member": member }, "key": { "name": "laptop", "source": "team" }, "name": name, "params": params }))
}
fn send(disk: &Path, request: &Value) -> Option<Value> {
    let mut socket = UnixStream::connect(disk.join("brain/engine.sock")).ok()?;
    socket.write_all(format!("{request}\n").as_bytes()).ok()?;
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).ok()?;
    serde_json::from_str(&line).ok()
}

/// Goes on for so long. A program that ended is started again, as `gbrain` does it with the next request.
fn wait(disk: &Path, child: &mut Option<Running>, ms: u64, ended: &AtomicUsize) {
    let until = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < until {
        if child.as_mut().is_none_or(|c| c.0.try_wait().unwrap().is_some()) {
            ended.fetch_add(1, SeqCst);
            *child = serve(disk).inspect_err(|why| assert!(why.contains("disk_full"), "{why}")).ok();
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Leaves this much room.
fn fill(disk: &Path, room: u64) {
    let out = Command::new("df").args(["-B1", "--output=avail"]).arg(disk).output().unwrap().stdout;
    let free: u64 = String::from_utf8(out).unwrap().lines().last().unwrap().trim().parse().unwrap();
    let _ = Command::new("fallocate").args(["-l", &free.saturating_sub(room).max(4096).to_string()]).arg(disk.join("filler")).output().unwrap();
}

fn mount(d: &Folder) -> PathBuf {
    let disk = d.0.join("disk");
    std::fs::create_dir_all(&disk).unwrap();
    run("truncate", &d.0, &["-s", "300M", "image"]);
    let me = run("id", &d.0, &["-u"]);
    run("mkfs.ext4", &d.0, &["-q", "-m", "0", "-E", &format!("root_owner={0}:{0}", me.trim()), "image"]);
    run("sudo", &d.0, &["-n", "mount", "-o", "loop", "image", "disk"]);
    disk
}

#[test]
fn a_full_disk_loses_no_confirmed_save_and_the_brain_goes_on_once_there_is_room() {
    if std::env::var_os("GBRAIN_POWER").is_none() {
        return println!("skipped: GBRAIN_POWER isn't set");
    }
    let rounds: usize = std::env::var("ROUNDS").map_or(16, |n| n.parse().unwrap());
    let d = Folder(std::env::temp_dir().join(format!("gbrain-full-{}", std::process::id())));
    std::fs::create_dir_all(&d.0).unwrap();
    let disk = &mount(&d);

    let repo = disk.join("team");
    std::fs::create_dir_all(&repo).unwrap();
    run("git", &repo, &["init", "-q", "-b", "main", "."]);
    std::fs::write(d.0.join("sources.json"), json!([{ "source": "team", "root": repo, "branch": "main" }]).to_string()).unwrap();
    let changes = WHO.map(|id| json!({ "change": { "PutMember": { "id": id, "email": format!("{id}@example.com") } } }).to_string());
    let team = json!({ "change": { "PutSource": { "id": "team", "owners": WHO } } });
    std::fs::write(d.0.join("changes.jsonl"), format!("{team}\n{}\n", changes.join("\n"))).unwrap();
    std::fs::write(d.0.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, &d.0, &["create", "disk/brain", "--columns", r#"{"m":2}"#, "--sources", "sources.json"]);
    run(PROGRAM, &d.0, &["load", "disk/brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);

    let mut child = Some(serve(disk).unwrap());
    let (over, full, failed, ended) = (AtomicBool::new(false), AtomicBool::new(false), AtomicUsize::new(0), AtomicUsize::new(0));
    let mut reads = 0;
    let said_why: Mutex<BTreeMap<String, usize>> = Mutex::default();
    let made = std::thread::scope(|threads| {
        let (over, full, failed, said_why) = (&over, &full, &failed, &said_why);
        let all = WHO.map(|who| {
            threads.spawn(move || {
                let mut n = 0;
                while !over.load(SeqCst) {
                    // A new page, a line in a file that all share, and a private page, which Git never has.
                    let mark = if n % 3 == 2 { "---\nvisibility: private\n---\n" } else { "" };
                    let text = format!("{mark}{who} saw {n}. {}\n", "word ".repeat(400));
                    let (name, params) = if n % 3 == 1 {
                        ("remember", json!({ "fact": format!("{who} saw {n}."), "provenance": "chat", "share": true, "request_id": format!("fact {n}") }))
                    } else {
                        ("put_page", json!({ "slug": format!("notes/{who}-{n}"), "content": text, "request_id": format!("page {n}") }))
                    };
                    let until = Instant::now() + Duration::from_secs(60);
                    loop {
                        match ask(disk, who, name, &params) {
                            Some(said) if said["answer"]["status"].is_string() => break,
                            Some(said) => {
                                failed.fetch_add(1, SeqCst);
                                *said_why.lock().unwrap().entry(said.to_string()).or_default() += 1;
                            }
                            None => {}
                        }
                        assert!(Instant::now() < until || full.load(SeqCst) && !over.load(SeqCst), "{who} can't save {n} though there is room: {:?}", said_why.lock().unwrap());
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    n += 1;
                }
                n
            })
        });
        let ends = Ends(over);
        for round in 0..rounds {
            wait(disk, &mut child, 700, &ended);
            full.store(true, SeqCst);
            fill(disk, [0, 64 << 10, 400 << 10, 6 << 20][round % 4]);
            wait(disk, &mut child, 1500, &ended);
            if round % 3 == 2 {
                drop(child.take());
                let _ = std::fs::remove_file(repo.join(".git/index.lock"));
                wait(disk, &mut child, 300, &ended);
            }
            // Whoever reads isn't kept from it.
            let page = json!({ "slug": "notes/alice-0", "include_content": true });
            if let Some(read) = child.is_some().then(|| ask(disk, "bob", "get_page", &page)).flatten() {
                assert!(read["answer"]["content"].as_str().is_some_and(|t| t.contains("alice saw 0.")), "{read}");
                reads += 1;
            }
            // Nor is a model paid for what couldn't be kept.
            if round % 4 == 0 && child.is_some() {
                let todo = send(disk, &json!({ "op": "unembedded", "column": "m", "most": 1, "skip": [] }));
                assert!(todo.as_ref().is_none_or(|t| t["error"]["code"] == "disk_full"), "{todo:?}");
            }
            std::fs::remove_file(disk.join("filler")).unwrap();
            full.store(false, SeqCst);
        }
        // Room for a start, and soon none for what follows: it doesn't start over and over, so people can read.
        let before = ended.load(SeqCst);
        full.store(true, SeqCst);
        fill(disk, 5 << 20);
        wait(disk, &mut child, 15_000, &ended);
        let again = ended.load(SeqCst) - before;
        assert!(again <= 2, "started {again} times in 15 seconds");
        std::fs::remove_file(disk.join("filler")).unwrap();
        full.store(false, SeqCst);
        wait(disk, &mut child, 5000, &ended);
        drop(ends);
        all.map(|t| t.join().unwrap())
    });
    println!("{made:?} saves, {} refused, {reads} times read while it was full, {} times started again", failed.load(SeqCst), ended.load(SeqCst));
    for (why, n) in said_why.lock().unwrap().iter() {
        println!("{n} times: {why}");
    }

    let last = json!({ "fact": "the last one", "provenance": "chat", "share": true, "request_id": "last" });
    let said = ask(disk, "dora", "remember", &last).unwrap();
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        let state = ask(disk, "dora", "get_write_request", &json!({ "request_id": "last" })).unwrap();
        if state["answer"]["persistence"]["git_state"] == "committed" {
            break;
        }
        assert!(Instant::now() < until, "{said}: {state}: {}", run("git", &repo, &["status", "--short"]));
        std::thread::sleep(Duration::from_millis(100));
    }
    let words = "word ".repeat(400);
    // As it goes on, after a start, and after one that makes the store again.
    for start in 0..3 {
        if start > 0 {
            drop(child.take());
            if start == 2 {
                std::fs::remove_file(disk.join("brain/records.redb")).unwrap();
            }
            child = Some(serve(disk).unwrap());
        }
        for (who, made) in WHO.iter().zip(made) {
            for n in (0..made).filter(|n| n % 3 != 1) {
                let page = ask(disk, who, "get_page", &json!({ "slug": format!("notes/{who}-{n}"), "include_content": true })).unwrap();
                let text = page["answer"]["content"].as_str().unwrap_or_else(|| panic!("start {start}: {page}"));
                assert!(text.contains(&format!("{who} saw {n}. {}", words.trim_end())), "start {start}: {page}");
            }
        }
        let found = send(disk, &json!({ "op": "query", "caller": { "member": "bob" }, "ask": { "text": "the last one", "limit": 5 } })).unwrap();
        assert_eq!(found["answer"]["results"][0]["citation"]["slug"], "memory/unattributed", "start {start}: {found}");
    }
    drop(child);
    assert!(!disk.join("brain/.room").exists());
    assert_eq!(run("git", &repo, &["status", "--porcelain"]), "");
    run("git", &repo, &["fsck", "--full", "--strict"]);
    let facts = run("git", &repo, &["show", "main:memory/unattributed.md"]);
    let files = run("git", &repo, &["ls-tree", "-r", "--name-only", "main"]);
    for (who, made) in WHO.iter().zip(made) {
        for n in 0..made {
            if n % 3 == 1 {
                assert_eq!(facts.lines().filter(|l| l.contains(&format!("| {who} saw {n}. |"))).count(), 1, "{who} {n}: {facts}");
            } else {
                assert_eq!(files.lines().any(|f| f == format!("notes/{who}-{n}.md")), n % 3 == 0, "{who} {n}");
            }
        }
    }
    let commits = run("git", &repo, &["log", "--format=%(trailers:key=Gbrain-Save,valueonly)"]);
    let mut ids: Vec<&str> = commits.lines().filter_map(|l| l.split(' ').next()).filter(|l| !l.is_empty()).collect();
    let all = ids.len();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), all, "a save is in Git twice");
}

/// Backups on a disk of their own that fills up: the oldest go, the newest whole one never does, and the brain doesn't notice.
#[test]
fn a_backup_that_finds_no_room_gives_up_old_ones_and_never_the_last() {
    use gbrain_query::{backup, brain::Brain};
    use gbrain_records::backups::Room;
    if std::env::var_os("GBRAIN_POWER").is_none() {
        return println!("skipped: GBRAIN_POWER isn't set");
    }
    let d = Folder(std::env::temp_dir().join(format!("gbrain-full-backups-{}", std::process::id())));
    std::fs::create_dir_all(&d.0).unwrap();
    let disk = mount(&d);
    let repo = d.0.join("team");
    std::fs::create_dir_all(&repo).unwrap();
    run("git", &repo, &["init", "-q", "-b", "main", "."]);
    std::fs::write(d.0.join("sources.json"), json!([{ "source": "team", "root": repo, "branch": "main" }]).to_string()).unwrap();
    std::fs::write(d.0.join("changes.jsonl"), json!({ "change": { "PutSource": { "id": "team" } } }).to_string()).unwrap();
    std::fs::write(d.0.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, &d.0, &["create", "brain", "--columns", r#"{"m":2}"#, "--sources", "sources.json"]);
    run(PROGRAM, &d.0, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    let (at, to) = (d.0.join("brain"), disk.join("kept"));
    let names = || -> Vec<String> { backup::list(&to).unwrap()["backups"].as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap().into()).collect() };
    let mut state = 1_u64;
    // 60 MB that nothing can be saved on, in a file that the brain's folder has.
    let mut other = || {
        let mut bytes = Vec::with_capacity(60 << 20);
        while bytes.len() < 60 << 20 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            bytes.extend_from_slice(&state.to_le_bytes());
        }
        std::fs::write(at.join("chats.json"), bytes).unwrap();
    };
    let brain = Brain::open(&at).unwrap();
    for (room, most) in [(Room::Bytes(0), 4), (Room::Bytes(30 << 20), 3)] {
        for _ in 0..7 {
            other();
            let said = brain.back_up_into(&at, &to, 7, room, "test").unwrap();
            assert_eq!(names()[0], said["backup"]["name"].as_str().unwrap());
            assert!((1..=most).contains(&names().len()), "{said}");
        }
    }
    // Somebody else fills the disk.
    let before = names();
    for (round, room) in [Room::Bytes(0), Room::Usual, Room::Bytes(0)].into_iter().enumerate() {
        fill(&disk, [0, 3 << 20, 300 << 10][round]);
        other();
        let why = brain.back_up_into(&at, &to, 7, room, "test").unwrap_err().to_string();
        assert!(why.contains("no_room_for_a_backup"), "{why}");
        assert_eq!(names(), before[..1], "the newest is there");
        std::fs::remove_file(disk.join("filler")).unwrap();
    }
    let files = std::fs::read_dir(&to).unwrap().filter(|f| f.as_ref().unwrap().file_name().to_string_lossy().ends_with(".pieces")).count();
    assert!(files <= 2, "nothing is left of those that failed: {files}");
    drop(brain);
    let (_, said) = backup::restore(&to, None, &d.0.join("again")).unwrap();
    assert_eq!(said["from"].as_str(), Some(before[0].as_str()));
}
