//! A machine is lost. On another one the program makes the brain again from clones of the repositories and the one file that `backup` made. That is the
//! older kind, which is written only where one is already. `backups.rs` has the newer one.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");
const COLUMNS: &str = r#"{"m":2}"#;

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

fn tried(program: &str, dir: &Path, args: &[&str]) -> Output {
    Command::new(program).current_dir(dir).args(args).output().unwrap()
}
fn run(program: &str, dir: &Path, args: &[&str]) -> String {
    let out = tried(program, dir, args);
    assert!(out.status.success(), "{program} {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}
fn refused(dir: &Path, args: &[&str], why: &str) {
    let out = tried(PROGRAM, dir, args);
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success() && said.contains(why), "{args:?}: {said}");
}
/// The first one of the older kind, as an older program made it.
fn older_kind(dir: &Path, to: &str) {
    gbrain_query::brain::Brain::open(&dir.join("brain")).unwrap().back_up(&dir.join(to)).unwrap();
}
fn serve(dir: &Path) -> Running {
    let mut child = Command::new(PROGRAM).arg("serve").arg(dir.join("brain")).stdout(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    assert!(ready.contains("ready"), "{ready}");
    Running(child)
}
fn send(dir: &Path, request: &Value) -> Value {
    let mut socket = UnixStream::connect(dir.join("brain/engine.sock")).unwrap();
    socket.write_all(format!("{request}\n").as_bytes()).unwrap();
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}
fn ask(dir: &Path, member: &str, source: &str, name: &str, params: &Value) -> Value {
    send(dir, &json!({ "op": "do", "caller": { "member": member }, "key": { "name": "laptop", "source": source }, "name": name, "params": params }))
}
fn done(said: Value) -> Value {
    assert!(said["answer"].is_object(), "{said}");
    said["answer"].clone()
}
fn put(dir: &Path, member: &str, source: &str, slug: &str, text: &str) -> Value {
    done(ask(dir, member, source, "put_page", &json!({ "slug": slug, "content": text, "source_id": source, "request_id": format!("put {slug}"), "force": true })))
}
fn in_git(dir: &Path, member: &str, source: &str, id: &str) {
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        let said = ask(dir, member, source, "get_write_request", &json!({ "request_id": id }));
        if said["answer"]["persistence"]["git_state"] == "committed" {
            return;
        }
        assert!(Instant::now() < until, "{said}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
/// What each of them reads and finds.
fn seen(dir: &Path) -> Vec<String> {
    let mut all = Vec::new();
    for who in ["olga", "bob"] {
        for (source, slug) in [("team", "town"), ("team", "plan"), ("team", "pay"), ("team", "gone"), ("team", "ferry"), ("team", "crane"), ("vault", "diary")] {
            let said = ask(dir, who, "team", "get_page", &json!({ "slug": slug, "source_id": source, "include_content": true }));
            all.push(format!("{who} {source}/{slug}: {} {}", said["answer"]["content"], said["refused"]["code"]));
        }
        for word in ["market", "salary", "secret", "erased", "ferry", "crane", "diary"] {
            let said = send(dir, &json!({ "op": "query", "caller": { "member": who }, "ask": { "text": word, "limit": 5 } }));
            let found: Vec<_> = said["answer"]["results"].as_array().unwrap().iter().map(|r| r["citation"]["slug"].to_string()).collect();
            all.push(format!("{who} asks for {word}: {found:?}"));
        }
    }
    all
}
fn repository(dir: &Path, name: &str) {
    std::fs::create_dir_all(dir.join(name)).unwrap();
    run("git", &dir.join(name), &["init", "-q", "-b", "main", "."]);
}
fn sources(dir: &Path) {
    let all = ["team", "vault"].map(|s| json!({ "source": s, "root": dir.join(s), "branch": "main" }));
    std::fs::write(dir.join("sources.json"), json!(all).to_string()).unwrap();
}

#[test]
fn a_backup_and_the_repositories_make_the_same_brain_on_another_machine() {
    let d = Folder(std::env::temp_dir().join(format!("gbrain-backup-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    let (old, new) = (&d.0.join("old"), &d.0.join("new"));
    for name in ["team", "vault"] {
        repository(old, name);
    }
    sources(old);
    let changes = [
        json!({ "change": { "PutSettings": { "owner": "olga" } } }),
        json!({ "change": { "PutMember": { "id": "olga", "email": "olga@example.com" } } }),
        json!({ "change": { "PutMember": { "id": "bob", "email": "bob@example.com" } } }),
        json!({ "change": { "PutSource": { "id": "team" } } }),
        json!({ "change": { "PutSource": { "id": "vault", "private_to": "owner" } } }),
    ];
    std::fs::write(old.join("changes.jsonl"), changes.map(|c| c.to_string()).join("\n")).unwrap();
    std::fs::write(old.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, old, &["create", "brain", "--columns", COLUMNS, "--sources", "sources.json"]);
    run(PROGRAM, old, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    older_kind(old, "../copy");
    older_kind(old, "../mine.gbrain");
    let running = serve(old);

    put(old, "olga", "team", "town", "The market is in the north.\n");
    put(old, "olga", "team", "plan", "What is planned.\n");
    put(old, "olga", "team", "gone", "To be erased.\n");
    put(old, "olga", "vault", "diary", "Dear diary.\n");
    in_git(old, "olga", "team", "put gone");
    in_git(old, "olga", "vault", "put diary");
    // Git keeps the open text of this one and has nothing of the next.
    let said = ask(old, "olga", "team", "put_page", &json!({ "slug": "plan", "content": "---\nvisibility: private\n---\nThe secret plan.\n", "source_id": "team", "request_id": "hide", "force": true }));
    done(said);
    put(old, "olga", "team", "pay", "---\nvisibility: private\n---\nThe salary.\n");
    let purge = json!({ "slug": "gone", "source_id": "team", "force": true, "purge": true, "request_id": "purge" });
    done(send(old, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "delete_page", "params": purge })));
    let fact = done(ask(old, "bob", "team", "remember", &json!({ "fact": "The ferry goes at nine.", "provenance": "chat", "share": true, "request_id": "fact" })));
    put(old, "bob", "team", "ferry", "The ferry is blue.\n");
    in_git(old, "bob", "team", "put ferry");

    let made: Value = serde_json::from_str(&run(PROGRAM, old, &["backup", "brain", "--to", "../copy"])).unwrap();
    let copy = d.0.join("copy");
    let has = std::fs::metadata(&copy).unwrap();
    assert_eq!((made["bytes"].as_u64(), has.permissions().mode() & 0o777), (Some(has.len()), 0o600), "{made}");
    // Another one takes its place, and nothing else does.
    run(PROGRAM, old, &["backup", "brain", "--to", "../copy"]);
    refused(old, &["backup", "brain", "--to", "sources.json"], "not_a_backup");
    let beside = [("copy.new", "somebody's"), ("mine.new", "somebody's")];
    for (name, text) in beside {
        std::fs::write(d.0.join(name), text).unwrap();
    }
    run(PROGRAM, old, &["backup", "brain", "--to", "../copy"]);
    run(PROGRAM, old, &["backup", "brain", "--to", "../mine.gbrain"]);
    for (name, text) in beside {
        assert_eq!(std::fs::read_to_string(d.0.join(name)).unwrap(), text, "{name}");
    }
    let left: Vec<_> = std::fs::read_dir(&d.0).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(left.len(), 5, "{left:?}");
    // Two brains on one machine have a backup each.
    run(PROGRAM, old, &["create", "other", "--columns", COLUMNS, "--sources", "sources.json"]);
    refused(old, &["backup", "other", "--to", "../copy"], "not_a_backup");
    refused(old, &["backup", "other", "--to", "brain/not-in-git"], "not_a_backup");
    std::fs::remove_dir_all(old.join("other")).unwrap();
    let was = seen(old);
    assert!(was.iter().any(|s| s.starts_with("olga team/pay") && s.contains("salary")) && was.iter().any(|s| s.starts_with("bob team/pay") && !s.contains("salary")), "{was:#?}");

    // Nothing else is left of the old machine.
    std::fs::create_dir_all(new).unwrap();
    for name in ["team", "vault"] {
        run("git", new, &["clone", "-q", old.join(name).to_str().unwrap(), name]);
    }
    drop(running);
    std::fs::remove_dir_all(old).unwrap();

    let restore = ["restore", "brain", "--from", "../copy", "--columns", COLUMNS, "--sources", "sources.json"];
    // A list with a mistake in it leaves nothing behind that would be in the way of the next try.
    std::fs::write(new.join("sources.json"), json!([{ "source": "team", "root": new.join("nowhere"), "branch": "main" }]).to_string()).unwrap();
    refused(new, &restore, "nowhere");
    let mut torn = std::fs::read(&copy).unwrap();
    torn.truncate(torn.len() / 2);
    std::fs::write(d.0.join("torn"), torn).unwrap();
    sources(new);
    refused(new, &["restore", "brain", "--from", "../torn", "--columns", COLUMNS, "--sources", "sources.json"], "not-in-git_damaged");
    // Nor does it touch what was in the folder.
    let kept = ["sources.json", "saves-a", "not-in-git"];
    for name in kept {
        std::fs::create_dir_all(new.join("brain")).unwrap();
        std::fs::write(new.join("brain").join(name), "somebody's").unwrap();
        for from in ["../copy", "../torn", "../none"] {
            refused(new, &["restore", "brain", "--from", from, "--columns", COLUMNS, "--sources", "sources.json"], "a_brain_is_there");
        }
        assert_eq!(std::fs::read_to_string(new.join("brain").join(name)).unwrap(), "somebody's", "{name}");
        std::fs::remove_file(new.join("brain").join(name)).unwrap();
    }
    let made: Value = serde_json::from_str(&run(PROGRAM, new, &restore)).unwrap();
    assert_eq!(made["sources_without_a_repository"], json!([]), "{made}");
    refused(new, &restore, "brain_exists");

    let _running = serve(new);
    assert_eq!(seen(new), was);
    // What was saved is known as saved.
    let again = done(ask(new, "bob", "team", "remember", &json!({ "fact": "The ferry goes at nine.", "provenance": "chat", "share": true, "request_id": "fact" })));
    assert_eq!(again["fact_id"].is_null(), fact["fact_id"].is_null());
    let facts = std::fs::read_to_string(new.join("team/memory/unattributed.md")).unwrap();
    assert_eq!(facts.matches("The ferry goes at nine.").count(), 1, "{facts}");
    put(new, "bob", "team", "crane", "The crane is new.\n");
    in_git(new, "bob", "team", "put crane");
    let history = run("git", &new.join("team"), &["log", "-p", "--all"]);
    assert!(!history.contains("salary") && !history.contains("secret plan"), "{history}");
}

#[test]
fn a_backup_and_a_restore_say_which_embeddings_have_to_be_made_again() {
    let d = Folder(std::env::temp_dir().join(format!("gbrain-backup-embeddings-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    repository(&d.0, "team");
    repository(&d.0, "vault");
    sources(&d.0);
    let said = |args: &[&str]| -> Value { serde_json::from_str(&run(PROGRAM, &d.0, args)).unwrap() };
    let backup = || said(&["backup", "brain", "--to", "copy"]);
    let restore = || said(&["restore", "brain", "--from", "copy", "--columns", COLUMNS, "--sources", "sources.json"]);

    run(PROGRAM, &d.0, &["create", "brain", "--columns", COLUMNS, "--sources", "sources.json"]);
    std::fs::write(d.0.join("changes.jsonl"), json!({ "change": { "PutSource": { "id": "team" } } }).to_string()).unwrap();
    std::fs::write(d.0.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, &d.0, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    older_kind(&d.0, "copy");
    let running = serve(&d.0);
    let request = json!({ "slug": "town", "content": "The market is in the north.\n", "source_id": "team", "request_id": "put town" });
    done(send(&d.0, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "put_page", "params": request })));
    let nothing = backup();
    assert_eq!(nothing["commits_only_on_this_machine"]["sources"], json!(["team", "vault"]), "{nothing}");
    assert!(nothing["notice"].is_null() && nothing["embeddings_not_in_it"].is_null(), "{nothing}");

    let left = send(&d.0, &json!({ "op": "unembedded", "column": "m", "most": 10 }));
    let made: Vec<_> = left["passages"].as_array().unwrap().iter().map(|p| json!({ "which": p["which"], "vector": [0.6, 0.8] })).collect();
    assert_eq!(send(&d.0, &json!({ "op": "embedded", "column": "m", "made": made }))["taken"], 1, "{left}");
    let with = backup();
    assert_eq!(with["embeddings_not_in_it"], 1, "{with}");
    assert!(with["notice"].as_str().unwrap().contains("brain/search"), "{with}");

    run(PROGRAM, &d.0, &["stop", "brain"]);
    drop(running);
    std::fs::rename(d.0.join("brain"), d.0.join("old")).unwrap();
    let without = restore();
    assert_eq!(without["embeddings_missing"], json!({ "m": { "passages": 1, "bytes": "The market is in the north.".len() } }), "{without}");
    assert!(without["from_the_backup"].as_str().unwrap().starts_with("Who is in, who reads which source"), "{without}");
    assert!(without["notice"].as_str().unwrap().starts_with("Passages without an embedding: 1, about 7 tokens."), "{without}");

    // As the notice says.
    std::fs::remove_dir_all(d.0.join("brain")).unwrap();
    std::fs::create_dir(d.0.join("brain")).unwrap();
    std::fs::rename(d.0.join("old/search"), d.0.join("brain/search")).unwrap();
    let kept = restore();
    assert_eq!(kept["embeddings_missing"], json!({ "m": { "passages": 0, "bytes": 0 } }), "{kept}");
    assert!(kept["notice"].is_null(), "{kept}");
}

/// A restored brain is the same one by its number, and goes on by itself. It takes the place of no backup that another machine made.
#[test]
fn a_restored_brain_leaves_the_backups_of_the_first_one_alone() {
    let d = Folder(std::env::temp_dir().join(format!("gbrain-backup-lines-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    let machines = ["one", "two", "three"].map(|m| d.0.join(m));
    let [one, two, three] = &machines;
    for m in &machines {
        repository(m, "team");
        repository(m, "vault");
        sources(m);
    }
    let restore = |m: &Path, from: &str| run(PROGRAM, m, &["restore", "brain", "--from", from, "--columns", COLUMNS, "--sources", "sources.json"]);
    let page = |m: &Path, slug: &str| {
        let private = "---\nvisibility: private\n---\nOnly here.\n";
        let request = json!({ "slug": slug, "content": private, "source_id": "team", "request_id": format!("put {slug}"), "force": true });
        done(send(m, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "put_page", "params": request })));
    };
    let has = |m: &Path, slug: &str| {
        let get = json!({ "slug": slug, "source_id": "team" });
        send(m, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "get_page", "params": get }))["answer"].is_object()
    };
    let backup = |m: &Path, to: &str| run(PROGRAM, m, &["backup", "brain", "--to", to]);

    run(PROGRAM, one, &["create", "brain", "--columns", COLUMNS, "--sources", "sources.json"]);
    std::fs::write(one.join("changes.jsonl"), json!({ "change": { "PutSource": { "id": "team" } } }).to_string()).unwrap();
    std::fs::write(one.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, one, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
    older_kind(one, "../kept");
    let _one = serve(one);
    page(one, "first");
    backup(one, "../kept");
    // Somebody tries it out.
    let said: Value = serde_json::from_str(&restore(two, "../kept")).unwrap();
    assert!(said["next_backups"].as_str().unwrap().contains("another file"), "{said}");
    older_kind(two, "../kept-two");
    let running = serve(two);
    page(one, "second");
    backup(one, "../kept");
    let newest = std::fs::read(d.0.join("kept")).unwrap();
    for n in 0..5 {
        page(two, &format!("trial-{n}"));
    }
    refused(two, &["backup", "brain", "--to", "../kept"], "backup_of_another_machine");
    assert_eq!(std::fs::read(d.0.join("kept")).unwrap(), newest);
    // It has one of its own, also after its store was made again, and the first one leaves that alone.
    backup(two, "../kept-two");
    run(PROGRAM, two, &["stop", "brain"]);
    drop(running);
    std::fs::remove_file(two.join("brain/records.redb")).unwrap();
    let _two = serve(two);
    backup(two, "../kept-two");
    refused(two, &["backup", "brain", "--to", "../kept"], "backup_of_another_machine");
    refused(one, &["backup", "brain", "--to", "../kept-two"], "backup_of_another_machine");
    backup(one, "../kept");

    // A link leads to the backup still, and what it leads to is the new one.
    std::os::unix::fs::symlink("kept", d.0.join("link")).unwrap();
    page(one, "third");
    let said: Value = serde_json::from_str(&backup(one, "../link")).unwrap();
    assert!(std::fs::symlink_metadata(d.0.join("link")).unwrap().is_symlink(), "{said}");
    restore(three, "../kept");
    let _three = serve(three);
    for (slug, is_there) in [("first", true), ("second", true), ("third", true), ("trial-0", false)] {
        assert_eq!(has(three, slug), is_there, "{slug}");
    }
}
