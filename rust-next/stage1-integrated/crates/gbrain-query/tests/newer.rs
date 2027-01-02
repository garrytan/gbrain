//! An older program on a brain that a newer one has written: it says so, and changes nothing, so the newer one goes on with everything.

use redb::{Database, ReadableTable, TableDefinition};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run(program: &str, dir: &Path, args: &[&str]) -> String {
    let out = Command::new(program).current_dir(dir).args(args).output().unwrap();
    assert!(out.status.success(), "{program} {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}
/// The program, or what it said instead of starting.
fn serve(dir: &Path) -> Result<Running, String> {
    let mut child = Command::new(PROGRAM).arg("serve").arg(dir.join("brain")).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    if ready.contains("ready") {
        return Ok(Running(child));
    }
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success());
    let said = String::from_utf8(out.stderr).unwrap();
    assert_eq!(out.status.code(), Some(76), "{said}");
    Err(said)
}
fn ask(dir: &Path, name: &str, params: &Value) -> Value {
    let request = json!({ "op": "do", "caller": { "local": true }, "key": { "name": "laptop", "source": "team" }, "name": name, "params": params });
    let mut socket = UnixStream::connect(dir.join("brain/engine.sock")).unwrap();
    socket.write_all(format!("{request}\n").as_bytes()).unwrap();
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

/// Every file below, but the two that only say who has the brain open.
fn files(at: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut all = BTreeMap::new();
    for one in std::fs::read_dir(at).unwrap().map(|e| e.unwrap().path()) {
        if one.is_dir() {
            all.extend(files(&one));
        } else if one.is_file() && !one.ends_with("brain/lock") {
            all.insert(one.clone(), std::fs::read(&one).unwrap());
        }
    }
    all
}
fn put_back(at: &Path, was: &BTreeMap<PathBuf, Vec<u8>>) {
    for one in files(at).keys() {
        std::fs::remove_file(one).unwrap();
    }
    for (one, bytes) in was {
        std::fs::write(one, bytes).unwrap();
    }
}
/// `not-in-git` as a newer program could write it, with its sum: lines of JSON and 64 digits.
fn write_beside(dir: &Path, change: impl Fn(&mut Value)) {
    let at = dir.join("brain/not-in-git");
    let all = std::fs::read(&at).unwrap();
    let mut it: Value = serde_json::from_slice(&all[..all.len() - 64]).unwrap();
    change(&mut it);
    std::fs::write(dir.join("beside"), format!("{it}\n")).unwrap();
    let program = if cfg!(target_os = "macos") { ("shasum", vec!["-a", "256", "beside"]) } else { ("sha256sum", vec!["beside"]) };
    let sum = run(program.0, dir, &program.1);
    std::fs::write(at, format!("{it}\n{}", &sum[..64])).unwrap();
    std::fs::remove_file(dir.join("beside")).unwrap();
}

#[test]
fn an_older_program_says_that_the_brain_is_a_newer_ones_and_changes_nothing() {
    let d = Folder(std::env::temp_dir().join(format!("gbrain-newer-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    let (dir, repo) = (&d.0, d.0.join("team"));
    std::fs::create_dir_all(&repo).unwrap();
    run("git", &repo, &["init", "-q", "-b", "main", "."]);
    std::fs::write(dir.join("sources.json"), json!([{ "source": "team", "root": repo, "branch": "main" }]).to_string()).unwrap();
    std::fs::write(dir.join("changes.jsonl"), format!("{}\n", json!({ "change": { "PutSource": { "id": "team" } } }))).unwrap();
    std::fs::write(dir.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, dir, &["create", "brain", "--columns", r#"{"m":2}"#, "--sources", "sources.json"]);
    run(PROGRAM, dir, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    let texts = [("open", "---\ntitle: Open\n---\nfor all\n"), ("mine", "---\ntitle: Mine\nvisibility: private\n---\nonly here\n")];
    let running = serve(dir).unwrap();
    for (slug, text) in texts {
        let said = ask(dir, "put_page", &json!({ "slug": slug, "content": text, "request_id": slug }));
        assert_eq!(said["answer"]["status"], "created_or_updated", "{said}");
    }
    let until = Instant::now() + Duration::from_secs(60);
    while ask(dir, "get_write_request", &json!({ "request_id": "open" }))["answer"]["persistence"]["git_state"] != "committed" {
        assert!(Instant::now() < until, "it isn't in Git");
        std::thread::sleep(Duration::from_millis(50));
    }
    // Killed, so what the last save needs is only in the log. A Git it started can go on for a moment, so the repository isn't looked at file by file.
    drop(running);

    let brain = &dir.join("brain");
    let was = files(brain);
    let in_git = || run("git", &repo, &["rev-parse", "main"]) + &run("git", &repo, &["status", "--porcelain"]);
    let git_was = in_git();
    let records = dir.join("brain/records.redb");
    let store_is = |more: i64| {
        let db = Database::create(&records).unwrap();
        let tx = db.begin_write().unwrap();
        let counters = TableDefinition::<&str, u64>::new("counters");
        {
            let mut counters = tx.open_table(counters).unwrap();
            let format = counters.get("format").unwrap().unwrap().value();
            counters.insert("format", format.checked_add_signed(more).unwrap()).unwrap();
        }
        tx.commit().unwrap();
    };
    let newer_beside = || write_beside(dir, |it| {
        it["format"] = json!(it["format"].as_u64().unwrap() + 1);
        it["waiting"] = json!("in another shape");
    });
    let ways: [(&str, &dyn Fn()); 6] = [
        ("its store", &|| store_is(1)),
        ("what is only beside Git", &newer_beside),
        ("the same, and the store is lost", &|| {
            newer_beside();
            std::fs::remove_file(&records).unwrap();
        }),
        ("only its store, and that is lost", &|| {
            write_beside(dir, |it| it["store"] = json!(it["store"].as_u64().unwrap() + 1));
            std::fs::remove_file(&records).unwrap();
        }),
        ("its list of repositories", &|| {
            let new = json!([{ "source": "team", "root": repo, "branch": "main", "new": true }]);
            std::fs::write(dir.join("brain/sources.json"), new.to_string()).unwrap();
        }),
        ("its list of embeddings", &|| std::fs::write(dir.join("brain/search-columns.json"), r#"{"m":{"dims":2}}"#).unwrap()),
    ];
    for (what, make_newer) in ways {
        make_newer();
        let newer = files(brain);
        let said = serve(dir).err().unwrap_or_else(|| panic!("{what}: it started"));
        assert!(said.contains("newer version of GBrain"), "{what}: {said}");
        let now = files(brain);
        // redb notes in its file that somebody has it open, so that one is looked at below.
        for one in newer.keys().chain(now.keys()).filter(|f| **f != records) {
            assert!(newer.get(one) == now.get(one), "{what}: {} was changed", one.display());
        }
        assert_eq!(in_git(), git_was, "{what}");
        // The newer one goes on with the store as the older one left it.
        if what == "its store" {
            store_is(-1);
        } else {
            put_back(brain, &was);
        }
        let running = serve(dir).unwrap();
        for (slug, text) in texts {
            let page = ask(dir, "get_page", &json!({ "slug": slug, "include_content": true }));
            assert!(page["answer"]["content"].as_str().unwrap().ends_with(text.rsplit("---\n").next().unwrap()), "{what}: {page}");
        }
        drop(running);
        put_back(brain, &was);
    }

}

/// A backup of an older program's brain comes back, and one of a newer program's isn't touched.
#[test]
fn a_backup_of_another_version_comes_back_only_if_that_is_older() {
    use gbrain_records::backups::{Backups, Cut, Folder as Kept, Of, Room, rows};
    let d = Folder(std::env::temp_dir().join(format!("gbrain-newer-backup-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    let (dir, repo) = (&d.0, d.0.join("team"));
    std::fs::create_dir_all(&repo).unwrap();
    run("git", &repo, &["init", "-q", "-b", "main", "."]);
    std::fs::write(dir.join("sources.json"), json!([{ "source": "team", "root": repo, "branch": "main" }]).to_string()).unwrap();
    std::fs::write(dir.join("changes.jsonl"), json!({ "change": { "PutSource": { "id": "team" } } }).to_string()).unwrap();
    std::fs::write(dir.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, dir, &["create", "brain", "--columns", r#"{"m":2}"#, "--sources", "sources.json"]);
    run(PROGRAM, dir, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    let running = serve(dir).unwrap();
    let text = "---\nvisibility: private\n---\nOnly here.\n";
    ask(dir, "put_page", &json!({ "slug": "diary", "content": text, "request_id": "diary" }));
    run(PROGRAM, dir, &["backup", "brain", "--to", "kept"]);
    drop(running);
    std::fs::rename(dir.join("brain"), dir.join("first")).unwrap();

    let all = Backups::read(&dir.join("kept")).unwrap();
    let was = &all.all[0];
    for (more, is_newer) in [(-2_i64, false), (-1, false), (1, true)] {
        // The same backup, but for the format of the store in it.
        let of = Of { brain: u128::from_str_radix(was.brain(), 16).unwrap(), line: was.line().into() };
        let to = dir.join(format!("other{more}"));
        let folder = Kept::open(&to, &of, Room::Bytes(0), std::sync::Arc::default()).unwrap();
        let mut run_ = folder.begin(was.at()).unwrap();
        for part in was.parts() {
            let n = run_.part(&part.name);
            let mut cut = Cut::new(n, 1 << 16);
            all.open(was).each(&part.name, |piece| {
                if part.name != "counters" {
                    return run_.piece(n, piece);
                }
                rows(piece, |k, v| {
                    let v = u64::from_be_bytes(v.try_into().unwrap());
                    let v = if k == b"format" { v.checked_add_signed(more).unwrap() } else { v };
                    cut.row(&mut run_, k, &v.to_be_bytes())
                })
            }).unwrap();
            cut.end(&mut run_).unwrap();
        }
        run_.done(was.about().clone()).unwrap();
        drop(folder);
        run("cp", dir, &["-r", "kept/git", &format!("other{more}/git")]);

        let out = Command::new(PROGRAM).current_dir(dir).args(["restore", "brain", "--from", &format!("other{more}")]).output().unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert_eq!((out.status.success(), said.contains("backup_newer")), (!is_newer, is_newer), "{more}: {said}");
        assert_eq!(dir.join("brain").exists(), !is_newer);
        if !is_newer {
            let running = serve(dir).unwrap();
            let page = ask(dir, "get_page", &json!({ "slug": "diary", "include_content": true }));
            assert!(page["answer"]["content"].as_str().unwrap().contains("Only here."), "{page}");
            drop(running);
            std::fs::remove_dir_all(dir.join("brain")).unwrap();
        }
    }
}
