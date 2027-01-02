//! A machine is lost. On another one the program makes the brain again from clones of the repositories and the one file that `backup` made. That is the
//! older kind, which is written only where one is already. The newer one, a folder, needs nothing else: see the second half.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-engine");
const COLUMNS: &str = r#"{"m":2}"#;

struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
struct Running(Child, PathBuf);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        // A Git that it was just starting has its socket for a moment longer.
        while UnixStream::connect(&self.1).is_ok() {
            std::thread::sleep(Duration::from_millis(1));
        }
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
    Running(child, dir.join("brain/engine.sock"))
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
    assert_eq!(again["status"], "already_saved", "{again} {fact}");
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

fn folder(name: &str) -> Folder {
    let d = Folder(std::env::temp_dir().join(format!("gbrain-backups-{name}-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    std::fs::create_dir_all(&d.0).unwrap();
    d
}
fn said(dir: &Path, args: &[&str]) -> Value {
    serde_json::from_str(&run(PROGRAM, dir, args)).unwrap()
}
/// Olga's brain, which Bob reads too, with these sources.
fn brain(dir: &Path, sources: &[(&str, &str)]) {
    let list: Vec<_> = sources.iter().map(|(s, root)| json!({ "source": s, "root": dir.join(root), "branch": "main" })).collect();
    std::fs::write(dir.join("sources.json"), json!(list).to_string()).unwrap();
    let mut changes = vec![
        json!({ "change": { "PutSettings": { "owner": "olga" } } }),
        json!({ "change": { "PutMember": { "id": "olga", "email": "olga@example.com" } } }),
        json!({ "change": { "PutMember": { "id": "bob", "email": "bob@example.com" } } }),
    ];
    for (s, _) in sources {
        let private = if *s == "vault" { json!({ "id": s, "private_to": "owner" }) } else { json!({ "id": s }) };
        changes.push(json!({ "change": { "PutSource": private } }));
    }
    std::fs::write(dir.join("changes.jsonl"), changes.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    std::fs::write(dir.join("vectors.jsonl"), "").unwrap();
    run(PROGRAM, dir, &["create", "brain", "--columns", COLUMNS, "--sources", "sources.json"]);
    run(PROGRAM, dir, &["load", "brain", "--changes", "changes.jsonl", "--vectors", "vectors.jsonl"]);
}
fn embed(dir: &Path) {
    let left = send(dir, &json!({ "op": "unembedded", "column": "m", "most": 100 }));
    let made: Vec<_> = left["passages"].as_array().unwrap().iter().map(|p| json!({ "which": p["which"], "vector": [0.6, 0.8] })).collect();
    send(dir, &json!({ "op": "embedded", "column": "m", "made": made }));
}
const PRIVATE: &str = "---\nvisibility: private\n---\n";

/// Nothing is left of the machine but the folder of backups, and it's all there: what Git has, what it hasn't, and what was still to be committed.
#[test]
fn a_folder_of_backups_is_enough_to_make_the_brain_again() {
    let d = folder("whole");
    let (old, new) = (&d.0.join("old"), &d.0.join("new"));
    for name in ["team", "vault"] {
        repository(old, name);
    }
    std::fs::create_dir_all(new).unwrap();
    run("git", old, &["init", "-q", "--bare", "-b", "main", "hub.git"]);
    run("git", &old.join("team"), &["remote", "add", "hub", "https://alice:t0ken@example.com/team.git"]);
    brain(old, &[("team", "team"), ("vault", "vault")]);
    std::fs::write(old.join("brain/chats.json"), "{\"chats\":1}").unwrap();
    let running = serve(old);
    put(old, "olga", "team", "town", "The market is in the north.\n");
    put(old, "olga", "team", "plan", "What is planned.\n");
    put(old, "olga", "team", "gone", "To be erased.\n");
    put(old, "olga", "vault", "diary", "Dear diary.\n");
    in_git(old, "olga", "team", "put gone");
    in_git(old, "olga", "vault", "put diary");
    done(ask(old, "olga", "team", "put_page", &json!({ "slug": "plan", "content": format!("{PRIVATE}The secret plan.\n"), "source_id": "team", "request_id": "hide", "force": true })));
    put(old, "olga", "team", "pay", &format!("{PRIVATE}The salary.\n"));
    let purge = json!({ "slug": "gone", "source_id": "team", "force": true, "purge": true, "request_id": "purge" });
    done(send(old, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "delete_page", "params": purge })));
    embed(old);
    let first = said(old, &["backup", "brain", "--to", "../kept"]);
    assert!(first["repositories_not_in_it"].is_null() && first["removed"] == json!([]), "{first}");
    // Not in a commit yet: somebody else's Git is at work.
    std::fs::write(old.join("team/.git/index.lock"), "").unwrap();
    put(old, "bob", "team", "ferry", "The ferry is blue.\n");
    let second = said(old, &["backup", "brain", "--to", "../kept"]);
    assert_eq!(second["kept"], 2, "{second}");
    let was = seen(old);

    // What's in there is for its owner only, and Git takes none of it.
    let mut all = vec![d.0.join("kept")];
    while let Some(at) = all.pop() {
        let mode = std::fs::metadata(&at).unwrap().permissions().mode() & 0o077;
        assert_eq!(mode, 0, "{}", at.display());
        if at.is_dir() {
            all.extend(std::fs::read_dir(&at).unwrap().map(|f| f.unwrap().path()));
        } else {
            assert!(!String::from_utf8_lossy(&std::fs::read(&at).unwrap()).contains("t0ken"), "{}", at.display());
        }
    }
    run("git", &d.0, &["init", "-q", "."]);
    assert!(!run("git", &d.0, &["status", "--porcelain", "--untracked-files=all"]).contains("kept/"));

    drop(running);
    std::fs::remove_dir_all(old).unwrap();
    let list = said(new, &["backups", "../kept"]);
    assert_eq!((list["backups"].as_array().unwrap().len(), &list["damaged"]), (2, &json!([])), "{list}");
    std::fs::create_dir(new.join("full")).unwrap();
    std::fs::write(new.join("full/mine"), "").unwrap();
    refused(new, &["restore", "full", "--from", "../kept"], "folder_not_empty");
    refused(new, &["restore", "brain", "--from", "../kept", "--at", "nowhere"], "no_backup");
    let back = said(new, &["restore", "brain", "--from", "../kept"]);
    assert_eq!(back["embeddings_missing"]["m"]["passages"], 1, "only the ferry's: {back}");
    // By itself it does nothing yet.
    assert!(!run("git", &new.join("brain/files/team"), &["log", "--format=%s", "-p"]).contains("ferry is blue"));
    assert!(new.join("brain/chats.json").exists());
    let hub = run("git", &new.join("brain/files/team"), &["remote", "get-url", "hub"]);
    assert_eq!(hub.trim(), "https://example.com/team.git");

    // It may be moved, and goes on where it was.
    std::fs::rename(new.join("brain"), d.0.join("elsewhere")).unwrap();
    std::fs::rename(d.0.join("elsewhere"), new.join("brain")).unwrap();
    let _running = serve(new);
    assert_eq!(seen(new), was);
    in_git(new, "bob", "team", "put ferry");
    put(new, "bob", "team", "crane", "The crane is new.\n");
    in_git(new, "bob", "team", "put crane");
    let history = run("git", &new.join("brain/files/team"), &["log", "-p", "--all"]);
    assert!(history.contains("crane is new") && !history.contains("salary") && !history.contains("secret plan"), "{history}");
    // Its backups stand beside those of the first one, and it takes away none of theirs.
    let third = said(new, &["backup", "brain", "--to", "../kept"]);
    assert_eq!(third["removed"], json!([]), "{third}");
    refused(new, &["restore", "again", "--from", "../kept"], "which_backup");
    // The older one as well.
    let name = list["backups"][1]["name"].as_str().unwrap();
    let back = said(new, &["restore", "again", "--from", "../kept", "--at", name]);
    assert_eq!(back["embeddings_missing"]["m"]["passages"], 0, "{back}");
}

/// Two sources in one repository are in one again, and a repository that is still there with all its commits is used, unless a brain follows it.
#[test]
fn sources_that_share_a_repository_share_it_after_a_restore() {
    let d = folder("shared");
    repository(&d.0, "notes");
    std::fs::create_dir_all(d.0.join("notes/a")).unwrap();
    std::fs::create_dir_all(d.0.join("notes/b")).unwrap();
    brain(&d.0, &[("one", "notes/a"), ("two", "notes/b")]);
    let running = serve(&d.0);
    put(&d.0, "olga", "one", "first", "In the first.\n");
    put(&d.0, "olga", "two", "second", "In the second.\n");
    in_git(&d.0, "olga", "one", "put first");
    in_git(&d.0, "olga", "two", "put second");
    let made = said(&d.0, &["backup", "brain", "--to", "kept"]);
    assert!(made["repositories_not_in_it"].is_null(), "{made}");
    drop(running);
    let reads = |dir: &Path| {
        let _running = serve(dir);
        for (source, slug, text) in [("one", "first", "In the first."), ("two", "second", "In the second.")] {
            let page = done(ask(dir, "olga", source, "get_page", &json!({ "slug": slug, "source_id": source, "include_content": true })));
            assert!(page["content"].as_str().unwrap().contains(text), "{page}");
        }
        put(dir, "olga", "two", "more", "More of it.\n");
        in_git(dir, "olga", "two", "put more");
    };

    let beside = d.0.join("beside");
    std::fs::create_dir(&beside).unwrap();
    let back = said(&d.0, &["restore", "beside/brain", "--from", "kept"]);
    let is = |n: usize| (back["repositories"][n]["is"].clone(), back["repositories"][n]["path"].clone());
    assert_eq!([is(0), is(1)], [(json!("from_the_backup"), json!("files/one/a/")), (json!("from_the_backup"), json!("files/one/b/"))], "{back}");
    reads(&beside);
    assert!(!d.0.join("notes/b/more.md").exists());

    std::fs::remove_dir_all(d.0.join("brain")).unwrap();
    let back = said(&d.0, &["restore", "brain", "--from", "kept"]);
    assert_eq!((&back["repositories"][0]["is"], &back["repositories"][1]["is"]), (&json!("as_it_was"), &json!("as_it_was")), "{back}");
    reads(&d.0);
    assert!(d.0.join("notes/b/more.md").exists());
}

/// Whatever was answered before a backup began is in it, and it holds up nobody.
#[test]
fn saves_go_on_while_backups_are_made() {
    let d = folder("busy");
    repository(&d.0, "team");
    brain(&d.0, &[("team", "team")]);
    let running = serve(&d.0);
    let saved = AtomicUsize::new(0);
    let before = std::thread::scope(|s| {
        let backups = s.spawn(|| {
            let mut before = 0;
            for _ in 0..8 {
                before = saved.load(Ordering::SeqCst);
                said(&d.0, &["backup", "brain", "--to", "kept"]);
            }
            before
        });
        while !backups.is_finished() {
            let n = saved.load(Ordering::SeqCst);
            put(&d.0, "olga", "team", &format!("page-{n}"), &format!("Number {n}.\n"));
            saved.store(n + 1, Ordering::SeqCst);
        }
        backups.join().unwrap()
    });
    let saved = saved.into_inner();
    assert!(before > 0 && saved > before, "{before} {saved}");
    // No Git is at work any more when its folder goes away.
    in_git(&d.0, "olga", "team", &format!("put page-{}", saved - 1));
    drop(running);
    std::fs::remove_dir_all(d.0.join("brain")).unwrap();
    std::fs::remove_dir_all(d.0.join("team")).unwrap();
    let list = said(&d.0, &["backups", "kept"]);
    assert_eq!(list["backups"].as_array().unwrap().len(), 7, "{list}");
    said(&d.0, &["restore", "brain", "--from", "kept"]);
    let _running = serve(&d.0);
    let has = |n: usize| ask(&d.0, "olga", "team", "get_page", &json!({ "slug": format!("page-{n}"), "source_id": "team" }))["answer"].is_object();
    // Without a gap: what is saved later is there only with all before it.
    let there: Vec<_> = (0..saved).map(has).collect();
    let all = there.iter().take_while(|is| **is).count();
    assert!(all >= before && there[all..].iter().all(|is| !is), "{before}: {there:?}");
}

/// The program is killed at any moment, in a backup and in a restore. What was there before is whole, and the next try works.
#[test]
fn a_backup_and_a_restore_can_be_cut_short_anywhere() {
    let d = folder("killed");
    repository(&d.0, "team");
    brain(&d.0, &[("team", "team")]);
    let mut n = 0;
    for ms in (0..160).step_by(12) {
        let running = serve(&d.0);
        put(&d.0, "olga", "team", &format!("page-{n}"), &format!("Number {n}.\n"));
        n += 1;
        std::thread::scope(|s| {
            s.spawn(|| tried(PROGRAM, &d.0, &["backup", "brain", "--to", "kept"]));
            std::thread::sleep(Duration::from_millis(ms));
            drop(running);
        });
        // Whichever is listed comes back.
        if d.0.join("kept").exists() {
            let list = said(&d.0, &["backups", "kept"]);
            assert_eq!(list["damaged"], json!([]), "{list}");
            if let Some(newest) = list["backups"][0]["name"].as_str() {
                said(&d.0, &["restore", "tried", "--from", "kept", "--at", newest]);
                std::fs::remove_dir_all(d.0.join("tried")).unwrap();
            }
        }
    }
    said(&d.0, &["backup", "brain", "--to", "kept"]);
    let left: Vec<_> = std::fs::read_dir(d.0.join("kept")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter(|f| f.ends_with(".new")).collect();
    assert!(left.is_empty(), "{left:?}");

    let mut whole = 0;
    for ms in (0..160).step_by(12) {
        let mut child = Command::new(PROGRAM).current_dir(&d.0).args(["restore", "again", "--from", "kept"]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        std::thread::sleep(Duration::from_millis(ms));
        let _ = child.kill();
        child.wait().unwrap();
        // All of it or nothing.
        if d.0.join("again").exists() {
            whole += 1;
            let status = said(&d.0, &["status", "again"]);
            assert_eq!(status["status"]["pages_indexed"], n, "{status}");
            std::fs::remove_dir_all(d.0.join("again")).unwrap();
        }
    }
    said(&d.0, &["restore", "again", "--from", "kept"]);
    let status = said(&d.0, &["status", "again"]);
    assert_eq!(status["status"]["pages_indexed"], n, "{status}");
    // One can also end before its mark is there.
    std::fs::create_dir(d.0.join(".once.restoring")).unwrap();
    said(&d.0, &["restore", "once", "--from", "kept"]);
    let left: Vec<_> = std::fs::read_dir(&d.0).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter(|f| f.starts_with('.')).collect();
    assert!(left.is_empty(), "{left:?} {whole}");
}

/// A Git of a restore that was killed goes on for a moment.
#[test]
fn what_a_killed_restore_left_is_removed_while_something_still_writes_there() {
    let d = folder("still-writes");
    repository(&d.0, "team");
    brain(&d.0, &[("team", "team")]);
    said(&d.0, &["backup", "brain", "--to", "kept"]);
    let left = d.0.join(".again.restoring");
    for _ in 0..3 {
        std::fs::create_dir_all(left.join("files/team")).unwrap();
        std::fs::write(left.join("restoring"), "").unwrap();
        let writers: Vec<_> = (0..4)
            .map(|w| {
                let write = format!("n=0; while [ $n -lt 1000 ] && : > {w}-$n; do n=$((n+1)); done");
                Command::new("sh").args(["-c", &write]).current_dir(left.join("files/team")).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
            })
            .collect();
        std::thread::sleep(Duration::from_millis(20));
        said(&d.0, &["restore", "again", "--from", "kept"]);
        for mut w in writers {
            w.wait().unwrap();
        }
        assert!(!left.exists());
        std::fs::remove_dir_all(d.0.join("again")).unwrap();
    }
}

/// What a clone alone would lose: what the remotes were known to have, the branch it goes to, a history that begins in the middle, and the newer hashes.
#[test]
fn a_restored_repository_goes_on_with_its_remote() {
    for format in ["sha1", "sha256"] {
        let d = folder(format);
        let git = |at: &str, args: &[&str]| run("git", &d.0.join(at), args);
        git("", &["init", "-q", "--bare", "-b", "main", &format!("--object-format={format}"), "hub.git"]);
        git("", &["clone", "-q", "hub.git", "first"]);
        for n in 0..3 {
            std::fs::write(d.0.join(format!("first/old-{n}.md")), format!("Old {n}.\n")).unwrap();
            git("first", &["add", "."]);
            git("first", &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qm", "old"]);
        }
        git("first", &["push", "-q", "origin", "main"]);
        git("", &["clone", "-q", "--depth", "1", &format!("file://{}", d.0.join("hub.git").display()), "team"]);
        brain(&d.0, &[("team", "team")]);
        let list = std::fs::read_to_string(d.0.join("brain/sources.json")).unwrap();
        let mut list: Value = serde_json::from_str(&list).unwrap();
        list[0]["push"] = "usual".into();
        std::fs::write(d.0.join("brain/sources.json"), list.to_string()).unwrap();
        let pushed = |slug: &str| {
            in_git(&d.0, "olga", "team", &format!("put {slug}"));
            let made = send(&d.0, &json!({ "op": "sync", "source": "team", "pull": true }));
            assert!(git("hub.git", &["ls-tree", "--name-only", "main"]).contains(slug), "{slug}: {made}");
        };
        let running = serve(&d.0);
        put(&d.0, "olga", "team", "town", "The market is in the north.\n");
        pushed("town");
        let known = |at: &str| git(at, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/worktree/gbrain/remotes", "refs/worktree/gbrain/had"]);
        let was = (known("team"), git("team", &["log", "--format=%H %s"]), git("team", &["config", "branch.main.merge"]));
        let made = said(&d.0, &["backup", "brain", "--to", "kept"]);
        assert!(made["repositories_not_in_it"].is_null(), "{made}");
        drop(running);
        // Pushed from elsewhere since.
        git("first", &["pull", "-q", "--ff-only"]);
        std::fs::write(d.0.join("first/later.md"), "Later.\n").unwrap();
        git("first", &["add", "."]);
        git("first", &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qm", "later"]);
        git("first", &["push", "-q", "origin", "main"]);
        std::fs::remove_dir_all(d.0.join("brain")).unwrap();
        std::fs::remove_dir_all(d.0.join("team")).unwrap();
        let back = said(&d.0, &["restore", "brain", "--from", "kept"]);
        let at = "brain/files/team";
        assert_eq!((known(at), git(at, &["log", "--format=%H %s"]), git(at, &["config", "branch.main.merge"])), was, "{back}");
        assert_eq!(was.0.lines().count(), 2, "{was:?}");
        assert!(git(at, &["status", "--porcelain"]).is_empty(), "{back}");
        let _running = serve(&d.0);
        put(&d.0, "olga", "team", "crane", "The crane is new.\n");
        pushed("crane");
        done(ask(&d.0, "olga", "team", "get_page", &json!({ "slug": "later", "source_id": "team" })));
        let status = said(&d.0, &["status", "brain"]);
        let team = &status["status"]["sources"]["team"];
        assert!(team.is_object() && team["trouble"].is_null(), "{status}");
    }
}

/// One repository on a disk that isn't there doesn't keep the rest from being saved.
#[test]
fn a_backup_without_one_repository_says_so() {
    let d = folder("without");
    repository(&d.0, "team");
    repository(&d.0, "vault");
    brain(&d.0, &[("team", "team"), ("vault", "vault")]);
    let running = serve(&d.0);
    put(&d.0, "olga", "team", "town", "The market is in the north.\n");
    in_git(&d.0, "olga", "team", "put town");
    drop(running);
    std::fs::rename(d.0.join("vault"), d.0.join("unplugged")).unwrap();
    let made = said(&d.0, &["backup", "brain", "--to", "kept"]);
    let missing = &made["repositories_not_in_it"];
    assert_eq!((missing.as_array().map(Vec::len), &missing[0]["source"]), (Some(1), &json!("vault")), "{made}");
    refused(&d.0, &["backup", "brain", "--to", "brain/kept"], "folder_in_the_brain");
    std::fs::remove_dir_all(d.0.join("brain")).unwrap();
    let back = said(&d.0, &["restore", "brain", "--from", "kept"]);
    assert_eq!(back["repositories"][1]["is"], "not_in_the_backup", "{back}");
    let _running = serve(&d.0);
    done(ask(&d.0, "olga", "team", "get_page", &json!({ "slug": "town", "source_id": "team" })));
}

fn git_in(dir: &Path, args: &[&str]) -> String {
    run("git", dir, &[&["-c", "user.name=Alice", "-c", "user.email=alice@example.com"], args].concat())
}
/// A repository in which a page has changed three times, and each time another one was added.
fn with_history(dir: &Path, name: &str) {
    repository(dir, name);
    let at = &dir.join(name);
    for n in 1..=3 {
        std::fs::write(at.join("plan.md"), format!("The {name} has plan {n}.\n")).unwrap();
        std::fs::write(at.join(format!("{name}-{n}.md")), format!("Page {n} of the {name}.\n")).unwrap();
        git_in(at, &["add", "."]);
        git_in(at, &["commit", "-qm", &format!("plan {n}")]);
    }
}
/// What is in the brain of a source that `with_history` made, with a private page and a fact of its own.
fn has_all_of(d: &Path, name: &str, is_there: bool) {
    let reads = |slug: &str| ask(d, "olga", name, "get_page", &json!({ "slug": slug, "source_id": name, "include_content": true })).to_string();
    for (slug, text) in [("plan", format!("The {name} has plan 3.")), (&format!("{name}-1"), format!("Page 1 of the {name}.")), (&format!("{name}-3"), format!("Page 3 of the {name}.")), (&format!("{name}-secret"), format!("The {name} is for sale."))] {
        assert_eq!(reads(slug).contains(&text), is_there, "{name}/{slug}: {}", reads(slug));
    }
    let facts = send(d, &json!({ "op": "recall", "caller": { "member": "olga" }, "ask": { "grep": format!("{name} opens"), "limit": 20 } }))["recalled"].to_string();
    assert_eq!(facts.contains("at nine"), is_there, "{facts}");
}
fn add_what_git_lacks(d: &Path, name: &str) {
    put(d, "olga", name, &format!("{name}-secret"), &format!("{PRIVATE}The {name} is for sale.\n"));
    done(ask(d, "olga", name, "remember", &json!({ "fact": format!("The {name} opens at nine."), "provenance": "chat", "source_id": name, "request_id": name })));
}
/// A Git process of an engine that was just stopped can still write in there, so they are put aside.
fn lose(d: &Path, all: &[&str]) {
    for name in all {
        let aside = (0..).map(|n| d.join(format!("lost-{n}"))).find(|at| !at.exists()).unwrap();
        std::fs::rename(d.join(name), aside).unwrap();
    }
}

/// A clone with a filter has its older files only at its remote, so nobody can make it again from the backup. That costs its history and nothing else.
#[test]
fn a_repository_that_lacks_a_part_keeps_nothing_else_from_coming_back() {
    let d = folder("partial");
    let d = &d.0;
    with_history(d, "team");
    with_history(d, "shop-origin");
    git_in(&d.join("shop-origin"), &["config", "uploadpack.allowFilter", "true"]);
    let url = format!("file://{}", d.join("shop-origin").display());
    git_in(d, &["clone", "-q", "--filter=blob:none", &url, "shop"]);
    brain(d, &[("team", "team"), ("shop", "shop")]);
    // Its pages have the name of the repository that they were made in.
    let shop_has_all = |d: &Path, plan: &str| {
        let page = |slug: &str| ask(d, "olga", "shop", "get_page", &json!({ "slug": slug, "source_id": "shop", "include_content": true })).to_string();
        assert!(page("plan").contains(plan) && page("shop-origin-1").contains("Page 1") && page("shop-secret").contains("The shop is for sale."), "{} {} {}", page("plan"), page("shop-origin-1"), page("shop-secret"));
        let facts = send(d, &json!({ "op": "recall", "caller": { "member": "olga" }, "ask": { "grep": "shop opens", "limit": 20 } }))["recalled"].to_string();
        assert!(facts.contains("at nine"), "{facts}");
    };
    let running = serve(d);
    for name in ["team", "shop"] {
        send(d, &json!({ "op": "sync", "source": name, "pull": false }));
        add_what_git_lacks(d, name);
    }
    drop(running);
    let commits = git_in(&d.join("team"), &["log", "--format=%H", "main"]);
    let made = said(d, &["backup", "brain", "--to", "kept"]);
    let missing = &made["repositories_not_in_it"];
    let why = missing[0]["why"].as_str().unwrap();
    assert_eq!((missing.as_array().map(Vec::len), &missing[0]["source"], &missing[0]["last_in"]), (Some(1), &json!("shop"), &Value::Null), "{made}");
    assert_eq!(said(d, &["backups", "kept"])["backups"][0]["without_the_commits_of"], json!(["shop"]));

    // Beside the brain that is there: each has its own.
    let back = said(d, &["restore", "beside", "--from", "kept"]);
    assert_eq!((&back["repositories"][0]["is"], &back["repositories"][1]["is"], &back["repositories"][1]["path"]), (&json!("from_the_backup"), &json!("not_in_the_backup"), &json!("files/shop")), "{back}");
    std::fs::remove_dir_all(d.join("beside")).unwrap();
    // In its place, and with the folder still there.
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert!(back["repositories"].as_array().unwrap().iter().all(|r| r["is"] == "as_it_was"), "{back}");
    std::fs::remove_dir_all(back["was_there"].as_str().unwrap()).unwrap();

    std::fs::create_dir(d.join("away")).unwrap();
    for name in ["brain", "team", "shop"] {
        std::fs::rename(d.join(name), d.join("away").join(name)).unwrap();
    }
    let back = said(d, &["restore", "brain", "--from", "kept"]);
    assert_eq!((&back["repositories"][0]["is"], &back["repositories"][1]["is"], &back["repositories"][1]["why"]), (&json!("from_the_backup"), &json!("not_in_the_backup"), &json!(why)), "{back}");
    assert!(git_in(&d.join("brain/files/team"), &["log", "--format=%H", "main"]).ends_with(&commits), "{back}");
    {
        let _running = serve(d);
        has_all_of(d, "team", true);
        shop_has_all(d, "plan 3.");
        put(d, "olga", "team", "crane", "The crane is new.\n");
        in_git(d, "olga", "team", "put crane");
        // Another folder under its name doesn't take its pages away.
        repository(d, "empty");
        with_history(d, "other");
        for other in ["empty", "other"] {
            let place = json!({ "source": "shop", "root": d.join(other), "branch": "main", "push": "never" });
            let said = send(d, &json!({ "op": "add_source", "place": place, "open": true, "is_older": false }));
            assert!(said["added"].is_null(), "{other}: {said}");
            send(d, &json!({ "op": "sync", "source": "shop", "pull": false }));
            shop_has_all(d, "plan 3.");
        }
        // Its own does.
        git_in(d, &["clone", "-q", &url, "shop"]);
        let place = json!({ "source": "shop", "root": d.join("shop"), "branch": "main", "push": "never" });
        let said = send(d, &json!({ "op": "add_source", "place": place, "open": true, "is_older": false }));
        assert_eq!(said["added"], true, "{said}");
        shop_has_all(d, "plan 3.");
        put(d, "olga", "shop", "shop-crane", "The crane of the shop.\n");
        in_git(d, "olga", "shop", "put shop-crane");
    }

    // What the backup said gets the rest, and then the next one is whole.
    lose(d, &["brain", "shop"]);
    for name in ["brain", "team", "shop"] {
        let _ = std::fs::remove_dir_all(d.join(name));
        std::fs::rename(d.join("away").join(name), d.join(name)).unwrap();
    }
    let how = why.split_once("This gets them: ").expect(why).1;
    run("sh", d, &["-c", how]);
    // The next fetch gets all of it too.
    let origin = &d.join("shop-origin");
    for n in 4..=6 {
        std::fs::write(origin.join("plan.md"), format!("The shop-origin has plan {n}.\n")).unwrap();
        git_in(origin, &["commit", "-qam", &format!("plan {n}")]);
    }
    git_in(&d.join("shop"), &["fetch", "-q"]);
    git_in(&d.join("shop"), &["merge", "-q", "--no-edit", "origin/main"]);
    let made = said(d, &["backup", "brain", "--to", "kept"]);
    assert!(made["repositories_not_in_it"].is_null(), "{made}");
    lose(d, &["brain", "team", "shop", "shop-origin"]);
    let back = said(d, &["restore", "brain", "--from", "kept"]);
    assert_eq!(back["repositories"][1]["is"], "from_the_backup", "{back}");
    let _running = serve(d);
    send(d, &json!({ "op": "sync", "source": "shop", "pull": false }));
    shop_has_all(d, "plan 6.");
}

/// The largest file with objects in there, with one bit another.
fn damage(git: &Path) {
    fn files(at: &Path, all: &mut Vec<PathBuf>) {
        for f in std::fs::read_dir(at).unwrap().map(|f| f.unwrap().path()) {
            if f.is_dir() { files(&f, all) } else if f.extension().is_none_or(|e| e == "pack") { all.push(f) }
        }
    }
    let mut all = Vec::new();
    files(&git.join("objects"), &mut all);
    let largest = all.into_iter().max_by_key(|f| std::fs::metadata(f).unwrap().len()).unwrap();
    let mut bytes = std::fs::read(&largest).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    std::fs::set_permissions(&largest, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::write(&largest, bytes).unwrap();
}
/// A disk that loses a bit in the commits of the backups. The next backup writes them anew, and until then a restore does without them.
#[test]
fn a_damaged_commit_in_the_backups_keeps_nothing_else_from_coming_back() {
    for packed in [false, true] {
        let d = folder(if packed { "damaged-pack" } else { "damaged" });
        let d = &d.0;
        with_history(d, "team");
        // The largest object is a file of an older commit, which is gone since.
        let mut noise = 7_u64;
        let long: String = (0..20_000).map(|_| { noise = noise.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1); char::from(b'a' + u8::try_from(noise >> 60).unwrap()) }).collect();
        std::fs::write(d.join("team/long.txt"), long).unwrap();
        git_in(&d.join("team"), &["add", "."]);
        git_in(&d.join("team"), &["commit", "-qm", "long"]);
        git_in(&d.join("team"), &["rm", "-q", "long.txt"]);
        git_in(&d.join("team"), &["commit", "-qm", "short"]);
        with_history(d, "shop");
        brain(d, &[("team", "team"), ("shop", "shop")]);
        let running = serve(d);
        for name in ["team", "shop"] {
            send(d, &json!({ "op": "sync", "source": name, "pull": false }));
            add_what_git_lacks(d, name);
        }
        drop(running);
        let first = said(d, &["backup", "brain", "--to", "kept"])["backup"]["name"].as_str().unwrap().to_owned();
        if packed {
            git_in(&d.join("kept/git"), &["gc", "-q"]);
        }
        damage(&d.join("kept/git"));
        std::fs::create_dir(d.join("away")).unwrap();
        for name in ["brain", "team", "shop"] {
            std::fs::rename(d.join(name), d.join("away").join(name)).unwrap();
        }
        let back = said(d, &["restore", "brain", "--from", "kept"]);
        assert_eq!((&back["repositories"][0]["is"], &back["repositories"][1]["is"]), (&json!("from_the_backup"), &json!("from_the_backup")), "{back}");
        assert!(back["repositories"][0]["without_history"].is_string() && back["repositories"][1]["without_history"].is_null(), "{back}");
        {
            let _running = serve(d);
            for name in ["team", "shop"] {
                has_all_of(d, name, true);
                put(d, "olga", name, &format!("{name}-crane"), "The crane is new.\n");
                in_git(d, "olga", name, &format!("put {name}-crane"));
                has_all_of(d, name, true);
            }
        }
        lose(d, &["brain"]);
        for name in ["brain", "team", "shop"] {
            std::fs::rename(d.join("away").join(name), d.join(name)).unwrap();
        }

        // One of the repositories isn't there when that is found.
        std::fs::rename(d.join("shop"), d.join("unplugged")).unwrap();
        let made = said(d, &["backup", "brain", "--to", "kept"]);
        assert!(made["commits_were_damaged"].is_string(), "{made}");
        assert_eq!((&made["repositories_not_in_it"][0]["source"], &made["repositories_not_in_it"][0]["last_in"]), (&json!("shop"), &json!(first)), "{made}");
        let made = said(d, &["backup", "brain", "--to", "kept"]);
        assert!(made["commits_were_damaged"].is_null(), "{made}");
        lose(d, &["brain", "team"]);
        // Each has what it had.
        for at in [first.as_str(), made["backup"]["name"].as_str().unwrap()] {
            let back = said(d, &["restore", "brain", "--from", "kept", "--at", at]);
            assert_eq!((&back["repositories"][0]["is"], &back["repositories"][0]["without_history"]), (&json!("from_the_backup"), &Value::Null), "{back}");
            assert_eq!(back["repositories"][1]["is"], if at == first { "from_the_backup" } else { "not_in_the_backup" }, "{back}");
            assert!(git_in(&d.join("brain/files/team"), &["log", "--format=%s", "main"]).ends_with("short\nlong\nplan 3\nplan 2\nplan 1\n"), "{back}");
            let running = serve(d);
            for name in ["team", "shop"] {
                has_all_of(d, name, true);
            }
            drop(running);
            lose(d, &["brain"]);
        }
    }
}

/// A repository on a disk that isn't there for a while is in no new backup. The last one that has it stays, however many come after it.
#[test]
fn the_last_backup_with_a_repository_stays_until_a_later_one_has_it() {
    let d = folder("needed");
    let d = &d.0;
    with_history(d, "team");
    with_history(d, "shop");
    brain(d, &[("team", "team"), ("shop", "shop")]);
    let backup = || said(d, &["backup", "brain", "--to", "kept"]);
    let names = || said(d, &["backups", "kept"])["backups"].as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    backup();
    let last = backup()["backup"]["name"].as_str().unwrap().to_owned();
    std::fs::rename(d.join("shop"), d.join("unplugged")).unwrap();
    // Found damaged, it's kept beside the new one for that backup alone. One that was there already has something else, and another's folder is nobody's.
    let aside = |n: u32| d.join("kept").join(format!("damaged-{last}_{n}"));
    run("cp", d, &["-r", "kept/git", aside(1).to_str().unwrap()]);
    let others = ["damaged-0.old".to_owned(), format!("damaged-{last}_1.saved")].map(|n| d.join("kept").join(n));
    others.iter().for_each(|at| std::fs::create_dir(at).unwrap());
    damage(&d.join("kept/git"));
    for _ in 0..9 {
        let made = backup();
        assert_eq!(made["repositories_not_in_it"][0]["last_in"], json!(last), "{made}");
    }
    assert_eq!((names().len(), names().last()), (8, Some(&last)));
    assert!(aside(1).exists() && aside(2).exists());
    std::fs::rename(d.join("unplugged"), d.join("shop")).unwrap();
    backup();
    assert!(names().len() == 7 && !names().contains(&last), "{:?}", names());
    assert!(!aside(1).exists() && !aside(2).exists() && others.iter().all(|at| at.exists()));

    // Its newest commit can't be read any more, so nothing says what it had.
    let last = names()[0].clone();
    let tip = git_in(&d.join("shop"), &["rev-parse", "main"]);
    std::fs::remove_file(d.join("shop/.git/objects").join(&tip[..2]).join(tip[2..].trim())).unwrap();
    let made = backup();
    assert_eq!((&made["repositories_not_in_it"][0]["source"], &made["repositories_not_in_it"][0]["last_in"]), (&json!("shop"), &json!(last)), "{made}");
}

/// A folder in the brain can have the name of a source that is in another repository since.
#[test]
fn a_repository_takes_no_others_place() {
    let d = folder("places");
    let d = &d.0;
    repository(d, "notes");
    for (name, text) in [("a/first.md", "In the first.\n"), ("b/second.md", "In the second.\n")] {
        std::fs::create_dir_all(d.join("notes").join(name).parent().unwrap()).unwrap();
        std::fs::write(d.join("notes").join(name), text).unwrap();
    }
    let notes = &d.join("notes");
    git_in(notes, &["add", "."]);
    git_in(notes, &["commit", "-qm", "all"]);
    brain(d, &[("one", "notes/a"), ("two", "notes/b")]);
    let sync = |all: &[&str]| {
        let _running = serve(d);
        all.iter().for_each(|s| drop(send(d, &json!({ "op": "sync", "source": s, "pull": false }))));
    };
    sync(&["one", "two"]);
    said(d, &["backup", "brain", "--to", "kept"]);
    lose(d, &["brain", "notes"]);
    let back = said(d, &["restore", "brain", "--from", "kept"]);
    let is = |back: &Value, n: usize| (back["repositories"][n]["is"].clone(), back["repositories"][n]["path"].clone());
    assert_eq!([is(&back, 0), is(&back, 1)], [(json!("from_the_backup"), json!("files/one/a/")), (json!("from_the_backup"), json!("files/one/b/"))], "{back}");

    run("git", d, &["clone", "-q", "brain/files/one", "new"]);
    let list = d.join("brain/sources.json");
    let mut places: Vec<Value> = serde_json::from_slice(&std::fs::read(&list).unwrap()).unwrap();
    places[0]["root"] = json!(d.join("new/a"));
    places.reverse();
    std::fs::write(&list, json!(places).to_string()).unwrap();
    sync(&["one", "two"]);
    let made = said(d, &["backup", "brain", "--to", "later"]);
    assert!(made["repositories_not_in_it"].is_null(), "{made}");
    lose(d, &["new"]);
    let back = said(d, &["restore", "brain", "--from", "later", "--replace"]);
    assert_eq!([is(&back, 0), is(&back, 1)], [(json!("as_it_was"), json!("files/one/b/")), (json!("from_the_backup"), json!("files/one-2/a/"))], "{back}");
    let _running = serve(d);
    for (source, slug, text) in [("one", "first", "In the first."), ("two", "second", "In the second.")] {
        let page = done(ask(d, "olga", source, "get_page", &json!({ "slug": slug, "source_id": source, "include_content": true })));
        assert!(page["content"].as_str().unwrap().contains(text), "{page}");
    }
}

/// A clone without its history is backed up as it is, and its history once it has it. An older backup that has more than a later one keeps it.
#[test]
fn a_backup_has_the_history_that_the_clone_has() {
    let d = folder("shallow");
    let d = &d.0;
    with_history(d, "origin");
    let url = format!("file://{}", d.join("origin").display());
    let clone = |more: &[&str]| drop(git_in(d, &[&["clone", "-q"], more, &[&url, "team"]].concat()));
    clone(&["--depth=1"]);
    // Another one stays as it was cloned.
    with_history(d, "far");
    git_in(d, &["clone", "-q", "--depth=1", &format!("file://{}", d.join("far").display()), "other"]);
    brain(d, &[("team", "team"), ("other", "other")]);
    let backup = || said(d, &["backup", "brain", "--to", "kept"])["backup"]["name"].as_str().unwrap().to_owned();
    let restored = |to: &str, at: &str| {
        let back = said(d, &["restore", to, "--from", "kept", "--at", at]);
        let team = back["repositories"].as_array().unwrap().iter().find(|r| r["source"] == "team").unwrap_or_else(|| panic!("{back}"));
        let count: usize = git_in(&d.join(to).join("files/team"), &["rev-list", "--count", "main"]).trim().parse().unwrap();
        let how = (count, team["without_history"].is_string());
        lose(d, &[to]);
        (back, how)
    };
    let first = backup();
    git_in(&d.join("team"), &["fetch", "-q", "--unshallow"]);
    let whole = backup();
    // A new clone without the history takes nothing from a backup that has it.
    lose(d, &["team"]);
    clone(&["--depth=1"]);
    backup();
    lose(d, &["team"]);
    let (_, how) = restored("again", &whole);
    assert_eq!(how, (3, false));
    damage(&d.join("kept/git"));
    clone(&["--depth=1"]);
    let last = backup();
    lose(d, &["brain", "team", "origin"]);
    for (at, commits) in [(first, None), (whole, Some(3)), (last, Some(1))] {
        let (back, (count, is_short)) = restored("brain", &at);
        assert!(commits.is_none_or(|n| count == n || is_short), "{at}: {count} {back}");
    }
}

/// Two sources are clones of one repository: one is cut off, and the other has all of its branch and only the end of another one.
#[test]
fn a_whole_branch_is_backed_up_whole_beside_one_that_is_cut_off() {
    let d = folder("beside");
    let d = &d.0;
    with_history(d, "origin");
    let (at, url) = (&d.join("origin"), format!("file://{}", d.join("origin").display()));
    git_in(d, &["clone", "-q", "--single-branch", &url, "team"]);
    git_in(at, &["switch", "-q", "--orphan", "side"]);
    for n in ["One", "Two"] {
        git_in(at, &["commit", "-q", "--allow-empty", "-m", n]);
    }
    git_in(&d.join("team"), &["fetch", "-q", "--depth=1", "origin", "side:side"]);
    git_in(d, &["clone", "-q", "--depth=1", "-b", "main", "--no-single-branch", &url, "early"]);
    for of in ["early", "team"] {
        let end = git_in(at, &["rev-parse", "side"]);
        git_in(&d.join(of), &["update-ref", "refs/worktree/gbrain/origin/side", end.trim()]);
    }
    brain(d, &[("early", "early"), ("team", "team")]);
    said(d, &["backup", "brain", "--to", "kept"]);
    lose(d, &["brain", "team", "early", "origin"]);
    said(d, &["restore", "brain", "--from", "kept"]);
    assert_eq!(git_in(&d.join("brain/files/team"), &["rev-list", "--count", "main"]).trim(), "3");
}

/// A commit that Git finds odd is as whole as it was.
#[test]
fn an_odd_commit_is_no_damaged_one() {
    let d = folder("odd");
    let d = &d.0;
    with_history(d, "team");
    let at = &d.join("team");
    let odd = git_in(at, &["cat-file", "commit", "main"]).replace("committer Alice <alice@example.com>", "committer Alice<alice@example.com>");
    std::fs::write(d.join("odd"), odd).unwrap();
    let odd = git_in(at, &["hash-object", "-t", "commit", "-w", "--literally", d.join("odd").to_str().unwrap()]);
    git_in(at, &["update-ref", "refs/heads/main", odd.trim()]);
    assert!(!tried("git", at, &["fsck"]).status.success());
    brain(d, &[("team", "team")]);
    for _ in 0..2 {
        let made = said(d, &["backup", "brain", "--to", "kept"]);
        assert!(made["commits_were_damaged"].is_null() && made["repositories_not_in_it"].is_null(), "{made}");
    }
    lose(d, &["brain", "team"]);
    let back = said(d, &["restore", "brain", "--from", "kept"]);
    assert_eq!((&back["repositories"][0]["is"], &back["repositories"][0]["without_history"]), (&json!("from_the_backup"), &Value::Null), "{back}");
}

/// gbrain has more about a brain in files beside the store. What was chosen or taken away there since the backup stays so.
#[test]
fn files_beside_the_store_go_on_from_the_living_brain() {
    let d = folder("files");
    let d = &d.0;
    repository(d, "team");
    repository(d, "news");
    brain(d, &[("team", "team"), ("news", "news")]);
    let write = |name: &str, text: &str| {
        let at = d.join("brain").join(name);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    };
    let read = |name: &str| std::fs::read_to_string(d.join("brain").join(name)).unwrap();
    let json_of = |name: &str| serde_json::from_str::<Value>(&read(name)).unwrap();
    let page = |parts: u32| format!("{PRIVATE}Words.\n").replace("---\nWords", &format!("transcript_archive:\n  messages: 2\n  parts: {parts}\n---\nWords"));
    let purge = |slug: &str| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "delete_page", "params": { "slug": slug, "source_id": "team", "force": true, "purge": true, "request_id": format!("purge {slug}") } })));
    let running = serve(d);
    put(d, "olga", "team", "one", &page(1));
    write("chats.redacted/one.json", r#"{"seen":1}"#);
    write("chats.redacted/old.json", r#"{"seen":1}"#);
    write("chats.names", "team one\n");
    write("chats.json", r#"{"off":false,"timezone":"UTC","reached":"2026-11-10","last":{"saved":1}}"#);
    write("google/team.json", r#"{"config":{"g_account":"a@example.com"},"gmail":{"history":"5"},"waiting":[]}"#);
    write("collectors/team.json", r#"{"settings":{}}"#);
    write("collectors/team.state", r#"{"reached":5}"#);
    write("collectors/team.items", "{\"item\":\"1\",\"made\":[1,2],\"slug\":\"a\"}\n{\"item\":\"3\",\"made\":[9],\"slug\":\"c\"}\n");
    write("collectors/account.lock", "1\n");
    said(d, &["backup", "brain", "--to", "kept"]);

    for (slug, parts) in [("two", 1), ("three", 1), ("four", 2), ("four-p2", 2), ("five", 2), ("five-p2", 2)] {
        put(d, "olga", "team", slug, &page(parts));
    }
    purge("three");
    purge("five-p2");
    write("chats.redacted/one.json", r#"{"seen":2}"#);
    write("chats.redacted/two.json", r#"{"seen":1}"#);
    write("chats.names", "team one\nteam two\nteam three\nteam four\nteam five\nteam four-p2\n");
    write("chats.json", r#"{"off":true,"source":"talks","timezone":"UTC","reached":"2026-11-20","last":{"saved":9}}"#);
    write("google/news.json", r#"{"config":{"g_account":"b@example.com"},"gmail":{"history":"7"}}"#);
    write("google/since.json", "{}");
    write("google/team.json", r#"{"config":{"g_account":"a@example.com","g_history_days":30},"redact_credentials":true,"gmail":{"history":"9"},"waiting":[1]}"#);
    write("collectors/team.json", r#"{"settings":{"start":"2026"}}"#);
    write("collectors/team.state", r#"{"reached":9}"#);
    write("collectors/team.items", "{\"item\":\"1\",\"made\":[3,4,5],\"slug\":\"b\"}\n{\"item\":\"2\",\"made\":[8],\"slug\":\"d\"}\n{\"item\":\"2\",\"ma");
    for name in ["collectors/news.json", "collectors/news.state", "collectors/news.items", "collectors/since.json", "collectors/since.state"] {
        write(name, "{}");
    }
    drop(running);
    said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert_eq!(["one", "old", "two"].map(|n| read(&format!("chats.redacted/{n}.json"))), [r#"{"seen":2}"#, r#"{"seen":1}"#, r#"{"seen":1}"#]);
    // The others are in neither the backup nor Git, so they are saved again.
    assert_eq!(read("chats.names"), "team one\nteam three\nteam five\n");
    assert_eq!(json_of("chats.json"), json!({ "off": true, "source": "talks", "timezone": "UTC", "reached": "2026-11-10", "last": { "saved": 1 } }));
    assert_eq!(json_of("google/team.json"), json!({ "config": { "g_account": "a@example.com", "g_history_days": 30 }, "redact_credentials": true, "gmail": { "history": "5" }, "waiting": [] }));
    // What was linked since reads everything again, and a source that the backup doesn't have stays away.
    assert_eq!((json_of("google/news.json"), d.join("brain/google/since.json").exists()), (json!({ "config": { "g_account": "b@example.com" } }), false));
    // How far it was read is from the backup. Which page is which item's is from the brain that lives, so no item gets a second page. The texts that
    // the service gave are known from both.
    let items = "{\"item\":\"1\",\"made\":[1,3,4,2,5],\"slug\":\"b\"}\n{\"item\":\"2\",\"made\":[8],\"slug\":\"d\"}\n{\"item\":\"3\",\"made\":[9],\"slug\":\"c\"}\n";
    assert_eq!(["json", "state", "items"].map(|end| read(&format!("collectors/team.{end}"))), [r#"{"settings":{"start":"2026"}}"#, r#"{"reached":5}"#, items]);
    let mut all: Vec<_> = std::fs::read_dir(d.join("brain/collectors")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
    all.sort();
    assert_eq!(all, ["news.items", "news.json", "team.items", "team.json", "team.state"]);
    for name in ["chats.redacted/one.json", "chats.names", "chats.json", "google/team.json", "google/news.json", "collectors/team.json", "collectors/team.items"] {
        assert_eq!(std::fs::metadata(d.join("brain").join(name)).unwrap().permissions().mode() & 0o077, 0, "{name}");
    }

    // Of one that can't be opened these can be read all the same, but not which pages it had.
    write("chats.redacted/one.json", r#"{"seen":3}"#);
    write("chats.json", "half a fi");
    write("records.redb", "torn");
    write("not-in-git", "torn");
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert!(back["not_known_what_was_forgotten_since"].is_string(), "{back}");
    assert_eq!((read("chats.redacted/one.json"), read("chats.json"), read("chats.names")), (r#"{"seen":3}"#.into(), "half a fi".into(), "team one\n".into()));

    // In another place one that can't be opened is perhaps another brain, whose sources have other readers.
    std::fs::create_dir_all(d.join("other/chats.redacted")).unwrap();
    for (name, text) in [("records.redb", "torn"), ("not-in-git", "torn"), ("chats.json", r#"{"source":"team"}"#), ("chats.redacted/three.json", "{}")] {
        std::fs::write(d.join("other").join(name), text).unwrap();
    }
    said(d, &["restore", "other", "--from", "kept", "--replace"]);
    assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(d.join("other/chats.json")).unwrap()).unwrap()["source"], Value::Null);
    assert!(!d.join("other/chats.redacted/three.json").exists());
}

/// A restore in the place of a brain that lives: everything of the backup is there again, but for what was forgotten since, and nothing is lost.
#[test]
fn a_restore_over_a_living_brain_brings_back_nothing_that_was_forgotten_since() {
    let d = folder("living");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    let private = |text: &str| format!("{PRIVATE}{text}\n");
    put(d, "olga", "team", "town", "The market is in the north.\n");
    put(d, "olga", "team", "plan", "What is planned.\n");
    put(d, "olga", "team", "gone", "To be erased.\n");
    put(d, "olga", "team", "pay", &private("The salary."));
    put(d, "olga", "team", "gone-too", &private("Private, and to be erased."));
    let fact = |text: &str, share: bool| {
        let said = done(ask(d, "olga", "team", "remember", &json!({ "fact": text, "provenance": "chat", "share": share, "request_id": text })));
        said["id"].as_str().unwrap().to_owned()
    };
    let facts = [fact("The ferry goes at nine.", true), fact("The ferry is late.", false), fact("The bridge is new.", true)];
    in_git(d, "olga", "team", "The bridge is new.");
    embed(d);
    said(d, &["backup", "brain", "--to", "kept"]);

    let local = |name: &str, params: Value| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": name, "params": params })));
    for slug in ["gone", "gone-too"] {
        local("delete_page", json!({ "slug": slug, "source_id": "team", "force": true, "purge": true, "request_id": format!("purge {slug}") }));
    }
    for id in &facts[..2] {
        done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    }
    done(ask(d, "olga", "team", "put_page", &json!({ "slug": "plan", "content": private("The secret plan."), "source_id": "team", "request_id": "hide", "force": true })));
    done(ask(d, "olga", "team", "put_page", &json!({ "slug": "pay", "content": private("Another salary."), "source_id": "team", "request_id": "raise", "force": true })));
    put(d, "olga", "team", "later", &private("Only here."));
    put(d, "olga", "team", "new", "In Git since.\n");
    in_git(d, "olga", "team", "put new");
    let head = run("git", &d.join("team"), &["rev-parse", "main"]);

    refused(d, &["restore", "brain", "--from", "kept", "--replace"], "brain_in_use");
    refused(d, &["restore", "brain", "--from", "kept"], "folder_not_empty");
    drop(running);
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    let forgotten = &back["forgotten_since"];
    assert_eq!((&forgotten["pages"], &forgotten["private"]), (&json!(["team/gone", "team/gone-too"]), &json!(["team/plan"])), "{back}");
    assert_eq!(back["repositories"][0]["is"], "as_it_was", "{back}");
    assert_eq!(run("git", &d.join("team"), &["rev-parse", "main"]), head);

    let running = serve(d);
    let reads = |who: &str, slug: &str| ask(d, who, "team", "get_page", &json!({ "slug": slug, "source_id": "team", "include_content": true }))["answer"]["content"].to_string();
    let check = || {
        send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
        for (who, slug, text) in [("bob", "town", "market"), ("olga", "pay", "The salary."), ("olga", "plan", "planned"), ("bob", "new", "In Git since")] {
            assert!(reads(who, slug).contains(text), "{who} {slug}: {}", reads(who, slug));
        }
        for (who, slug) in [("bob", "plan"), ("bob", "pay"), ("olga", "gone"), ("olga", "gone-too"), ("olga", "later")] {
            assert_eq!(reads(who, slug), "null", "{who} {slug}");
        }
        for (word, is_there) in [("nine", false), ("late", false), ("bridge", true)] {
            let said = send(d, &json!({ "op": "recall", "caller": { "member": "olga" }, "ask": { "grep": "the", "limit": 20 } }))["recalled"].clone();
            assert_eq!(said.to_string().contains(word), is_there, "{word}: {said}");
        }
    };
    check();
    put(d, "olga", "team", "crane", "The crane is new.\n");
    in_git(d, "olga", "team", "put crane");
    let history = run("git", &d.join("team"), &["log", "-p", "main"]);
    assert!(!history.contains("salary") && !history.contains("secret plan") && !history.contains("Private, and"), "{history}");
    // Its backups go on in the same row.
    assert_eq!(said(d, &["backup", "brain", "--to", "kept"])["kept"], 2);
    said(d, &["backups", "kept"]);
    drop(running);
    // Also in a store that is made again.
    std::fs::remove_file(d.join("brain/records.redb")).unwrap();
    let running = serve(d);
    check();
    drop(running);

    // The one that was there is whole.
    let old = PathBuf::from(back["was_there"].as_str().unwrap());
    let aside = d.join("aside");
    std::fs::create_dir(&aside).unwrap();
    std::fs::rename(&old, aside.join("brain")).unwrap();
    std::fs::rename(d.join("brain"), d.join("restored")).unwrap();
    let running = serve(&aside);
    let later = ask(&aside, "olga", "team", "get_page", &json!({ "slug": "later", "source_id": "team", "include_content": true }));
    assert!(later["answer"]["content"].as_str().unwrap().contains("Only here."), "{later}");
    drop(running);

    // One that can't be opened can be replaced too, and then nobody knows what was forgotten.
    std::fs::rename(d.join("restored"), d.join("brain")).unwrap();
    std::fs::write(d.join("brain/not-in-git"), "torn").unwrap();
    std::fs::write(d.join("brain/records.redb"), "torn").unwrap();
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert!(back["forgotten_since"].is_null() && back["not_known_what_was_forgotten_since"].is_string(), "{back}");
    let _running = serve(d);
    assert!(reads("olga", "pay").contains("The salary."));
}

/// What Git never had, or doesn't have yet, is in no commit that could take it away again.
#[test]
fn what_was_forgotten_outside_of_git_doesnt_come_back_with_a_living_brain() {
    let d = folder("forgotten");
    let d = &d.0;
    repository(d, "team");
    repository(d, "vault");
    brain(d, &[("team", "team"), ("vault", "vault")]);
    let running = serve(d);
    let private = |title: &str, text: &str| format!("---\ntitle: {title}\nvisibility: private\n---\n\n{text}\n");
    let fact = |text: &str, visibility: &str| {
        let params = json!({ "fact": text, "provenance": "chat", "visibility": visibility, "source_id": "team", "request_id": text });
        done(ask(d, "olga", "team", "remember", &params))["id"].as_str().unwrap().to_owned()
    };
    put(d, "olga", "team", "town", "The market is in the north.\n");
    put(d, "olga", "team", "titled", &private("First title", "This text stays."));
    put(d, "olga", "team", "goes", &private("It goes away", "It goes to another source."));
    put(d, "olga", "team", "stays", &private("It stays", "Nobody forgets this."));
    let hidden = fact("The ferry sinks.", "private");
    fact("The bridge is old.", "private");
    let open = fact("The tower leans.", "world");
    fact("The tower is high.", "world");
    in_git(d, "olga", "team", "The tower is high.");
    said(d, &["backup", "brain", "--to", "kept"]);

    let local = |name: &str, params: Value| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": name, "params": params })));
    let purge = |source: &str, slug: &str| local("delete_page", json!({ "slug": slug, "source_id": source, "force": true, "purge": true, "request_id": format!("purge {slug}") }));
    done(ask(d, "olga", "team", "put_page", &json!({ "slug": "titled", "content": private("Second title", "This text stays."), "source_id": "team", "request_id": "title", "force": true })));
    purge("team", "titled");
    let seen = local("move_page", json!({ "slug": "goes", "source_id": "team", "to": "vault", "preview": true }));
    local("move_page", json!({ "slug": "goes", "source_id": "team", "to": "vault", "expected_revision": seen["was"]["revision"], "request_id": "move" }));
    purge("vault", "goes");
    done(ask(d, "olga", "team", "forget", &json!({ "id": hidden, "request_id": "forget it" })));
    // Somebody has the file open, so this one isn't committed.
    let page = d.join("team/memory/unattributed.md");
    let was = std::fs::read_to_string(&page).unwrap();
    std::fs::write(&page, format!("{was}\nNot done yet.\n")).unwrap();
    done(ask(d, "olga", "team", "forget", &json!({ "id": open, "request_id": "forget this too" })));
    std::fs::write(&page, was).unwrap();
    drop(running);

    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert_eq!(back["forgotten_since"], json!({ "pages": ["team/titled", "team/goes"], "facts": 2, "facts_about": ["team"], "perhaps_forgotten": [], "private": [], "still_there": [], "still_open": [] }), "{back}");
    let running = serve(d);
    let check = || {
        for who in ["olga", "bob"] {
            let said = send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": "the", "limit": 20 } }))["recalled"].to_string();
            for (word, is_there) in [("sinks", false), ("leans", false), ("old", who == "olga"), ("high", true)] {
                assert_eq!(said.contains(word), is_there, "{who} {word}: {said}");
            }
            for (source, slug) in [("team", "titled"), ("team", "goes"), ("vault", "goes")] {
                assert!(ask(d, who, "team", "get_page", &json!({ "slug": slug, "source_id": source }))["refused"].is_object(), "{who} {source}/{slug}");
            }
            let found = send(d, &json!({ "op": "query", "caller": { "member": who }, "ask": { "text": "ferry sinks tower leans", "limit": 9 } })).to_string();
            assert!(!found.contains("The ferry sinks") && !found.contains("The tower leans"), "{who}: {found}");
        }
        assert!(ask(d, "olga", "team", "get_page", &json!({ "slug": "stays", "source_id": "team" }))["answer"].is_object());
    };
    check();
    send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    put(d, "olga", "team", "crane", "The crane is new.\n");
    in_git(d, "olga", "team", "put crane");
    check();
    assert!(!run("git", &d.join("team"), &["show", "main:memory/unattributed.md"]).lines().any(|l| l.contains("leans") && !l.contains("~~")));
    drop(running);
    std::fs::remove_file(d.join("brain/records.redb")).unwrap();
    let _running = serve(d);
    check();
}

/// What was made private since is that before anybody asks for the first time, also if the commit that says so is lost.
#[test]
fn a_fact_made_private_since_the_backup_isnt_open_for_a_moment() {
    let d = folder("closed");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    done(ask(d, "olga", "team", "remember", &json!({ "fact": "The ferry sinks.", "provenance": "chat", "visibility": "world", "request_id": "it" })));
    put(d, "olga", "team", "plan", "What is planned.\n");
    in_git(d, "olga", "team", "put plan");
    said(d, &["backup", "brain", "--to", "kept"]);
    let page = d.join("team/memory/unattributed.md");
    let text = std::fs::read_to_string(&page).unwrap();
    std::fs::write(&page, text.replace("| world |", "| private |")).unwrap();
    let page = d.join("team/plan.md");
    std::fs::write(&page, format!("{PRIVATE}{}", "What is planned.\n")).unwrap();
    run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qam", "closed"]);
    send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    drop(running);
    for is in ["as_it_was", "from_the_backup"] {
        let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
        assert_eq!(back["repositories"][0]["is"], is, "{back}");
        let brain = gbrain_query::brain::Brain::open(&d.join("brain")).unwrap();
        let all = brain.records.now().unwrap().from_facts(|f| f.visibility.clone()).unwrap();
        assert_eq!(all.into_iter().flatten().map(|f| f.1).collect::<Vec<_>>(), ["private"], "{is}");
        drop(brain);
        if is == "as_it_was" {
            std::fs::rename(d.join("team"), d.join("unplugged")).unwrap();
        }
    }
    let _running = serve(d);
    for _ in 0..2 {
        let facts = send(d, &json!({ "op": "recall", "caller": { "member": "bob" }, "ask": { "grep": "ferry", "limit": 9 } }))["recalled"].to_string();
        assert!(facts != "null" && !facts.contains("sinks"), "{facts}");
        let plan = ask(d, "bob", "team", "get_page", &json!({ "slug": "plan", "source_id": "team" }));
        assert!(plan["refused"].is_object(), "{plan}");
        send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    }
}

/// The same words can be somebody else's, a fact can have been replaced, closed or moved before it was forgotten, and Git can have less than the backup.
#[test]
fn what_the_living_brain_knows_is_about_the_same_fact() {
    let d = folder("same");
    let d = &d.0;
    repository(d, "team");
    repository(d, "vault");
    brain(d, &[("team", "team"), ("vault", "vault")]);
    let running = serve(d);
    let fact = |text: &str, entity: &str, visibility: &str, more: Value| {
        let mut params = json!({ "fact": text, "provenance": "chat", "visibility": visibility, "entity": entity, "source_id": "team", "request_id": format!("{text} {entity}") });
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        done(ask(d, "olga", "team", "remember", &params))["id"].as_str().unwrap().to_owned()
    };
    let forget = |id: &str| done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    put(d, "olga", "team", "town", "The market is in the north, see [[tower]].\n");
    put(d, "olga", "team", "tower", "It's old.\n");
    put(d, "olga", "team", "harbour", "The boats are blue.\n");
    put(d, "olga", "team", "diary", &format!("{PRIVATE}Dear diary.\n"));
    let leans = fact("The tower leans.", "tower", "world", json!({}));
    fact("The tower stands.", "tower", "world", json!({ "replaces": leans }));
    fact("The ferry sinks.", "diary", "private", json!({}));
    fact("Lives in Bergen.", "alice", "world", json!({}));
    in_git(d, "olga", "team", "Lives in Bergen. alice");
    // These two are in no commit when the backup is made.
    std::fs::write(d.join("team/.git/index.lock"), "").unwrap();
    fact("The captain sings.", "harbour", "world", json!({}));
    let drinks = fact("The mayor drinks.", "town", "world", json!({}));
    said(d, &["backup", "brain", "--to", "kept"]);
    let lost = d.join("lost");
    run("cp", d, &["-r", "team", "lost"]);
    std::fs::remove_file(d.join("team/.git/index.lock")).unwrap();
    std::fs::remove_file(lost.join(".git/index.lock")).unwrap();
    in_git(d, "olga", "team", "The mayor drinks. town");

    for page in ["town", "harbour"] {
        let page = d.join(format!("team/{page}.md"));
        let text = std::fs::read_to_string(&page).unwrap();
        assert_eq!(text.matches("| world |").count(), 1, "{text}");
        std::fs::write(&page, text.replace("| world |", "| private |")).unwrap();
    }
    run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qam", "closed"]);
    send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    forget(&drinks);
    forget(&leans);
    let local = |params: Value| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "move_page", "params": params })));
    let seen = local(json!({ "slug": "diary", "source_id": "team", "to": "vault", "preview": true }));
    local(json!({ "slug": "diary", "source_id": "team", "to": "vault", "expected_revision": seen["was"]["revision"], "request_id": "move" }));
    // It has another id there.
    let there = send(d, &json!({ "op": "recall", "caller": { "member": "olga" }, "ask": { "grep": "ferry", "limit": 9 } }));
    forget(there["recalled"]["facts"][0]["fact_id"].as_str().unwrap());
    put(d, "olga", "team", "people/alice", "She's nice.\n");
    fact("Lives in Bergen.", "companies/alice", "private", json!({}));
    drop(running);

    // What Git had of all that since is gone.
    // A Git that it was just running may still write there.
    std::fs::rename(d.join("team"), d.join("team-then")).unwrap();
    std::fs::rename(&lost, d.join("team")).unwrap();
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert_eq!((&back["forgotten_since"]["facts"], &back["forgotten_since"]["still_there"], &back["forgotten_since"]["still_open"]), (&json!(3), &json!([]), &json!(["team/harbour"])), "{back}");
    let running = serve(d);
    let check = || {
        for who in ["olga", "bob"] {
            let ask_for = json!({ "grep": "the", "limit": 20, "include_expired": true });
            let the = send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": ask_for }))["recalled"].to_string();
            for (word, is_there) in [("leans", false), ("sinks", false), ("drinks", false), ("sings", who == "olga"), ("stands", true)] {
                assert_eq!(the.contains(word), is_there, "{who} {word}: {the}");
            }
            let lives = send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": "Bergen", "limit": 9 } }))["recalled"].to_string();
            assert!(lives.contains("Lives in Bergen"), "{who}: {lives}");
            let town = done(ask(d, who, "team", "get_page", &json!({ "slug": "town", "source_id": "team", "include_content": true })));
            let text = town["content"].as_str().unwrap();
            assert!(text.contains("The market is in the north") && !text.contains("| The mayor drinks"), "{who}: {town}");
            for text in ["The market is in the north", "The boats are blue"] {
                let found = send(d, &json!({ "op": "query", "caller": { "member": who }, "ask": { "text": text, "limit": 5 } })).to_string();
                assert!(found.contains(text), "{who} {text}: {found}");
            }
        }
    };
    check();
    put(d, "olga", "team", "crane", "The crane is new.\n");
    in_git(d, "olga", "team", "put crane");
    check();
    let town = run("git", &d.join("team"), &["show", "main:town.md"]);
    let row = |word: &str| town.lines().find(|l| l.contains(word)).unwrap_or_else(|| panic!("{town}")).to_owned();
    assert!(row("drinks").contains("~~"), "{town}");
    drop(running);
    std::fs::remove_file(d.join("brain/records.redb")).unwrap();
    let _running = serve(d);
    check();
}

/// Git can have a fact that the backup doesn't, and not yet that it was forgotten. And the living brain can have been made again from Git, with other numbers.
#[test]
fn what_git_brings_back_is_forgotten_too() {
    let d = folder("brought");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    let fact = |text: &str, entity: &str| {
        let params = json!({ "fact": text, "provenance": "chat", "visibility": "world", "entity": entity, "source_id": "team", "request_id": format!("{text} {entity}") });
        done(ask(d, "olga", "team", "remember", &params));
        in_git(d, "olga", "team", &format!("{text} {entity}"));
    };
    put(d, "olga", "team", "people/alice", "She's nice.\n");
    put(d, "olga", "team", "people/charlie", "He's nice too.\n");
    fact("Lives in Bergen.", "people/alice");
    fact("Lives in Bergen.", "people/charlie");
    said(d, &["backup", "brain", "--to", "kept"]);
    fact("Sold the boat.", "people/charlie");
    drop(running);
    std::fs::remove_file(d.join("brain/records.redb")).unwrap();
    let running = serve(d);
    std::fs::write(d.join("team/.git/index.lock"), "").unwrap();
    let of = |who: &str, dir: &Path| -> Vec<(String, String)> {
        let all = send(dir, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "entity": "people/charlie", "limit": 9 } }));
        all["recalled"]["facts"].as_array().unwrap().iter().map(|f| (f["fact"].as_str().unwrap().into(), f["fact_id"].as_str().unwrap().into())).collect()
    };
    let his = of("olga", d);
    assert_eq!(his.len(), 2, "{his:?}");
    for (_, id) in his {
        done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    }
    drop(running);
    std::fs::remove_file(d.join("team/.git/index.lock")).unwrap();
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert_eq!((&back["forgotten_since"]["facts"], &back["forgotten_since"]["still_there"]), (&json!(2), &json!([])), "{back}");
    let _running = serve(d);
    for who in ["olga", "bob"] {
        assert_eq!(of(who, d), []);
        let all = send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": "Bergen", "limit": 9 } }));
        let all = all["recalled"]["facts"].as_array().unwrap();
        assert!(all.len() == 1 && all[0]["entity_slug"] == "people/alice", "{who}: {all:?}");
    }
}

/// What a page is called when a fact on it is forgotten isn't always what it was called in the backup.
#[test]
fn a_forgotten_fact_is_found_by_its_number_and_by_every_name_of_its_page() {
    let d = folder("renamed");
    let d = &d.0;
    repository(d, "team");
    repository(d, "vault");
    brain(d, &[("team", "team"), ("vault", "vault")]);
    let running = serve(d);
    let fact = |text: &str, entity: &str, visibility: &str| {
        let params = json!({ "fact": text, "provenance": "chat", "visibility": visibility, "entity": entity, "source_id": "team", "request_id": format!("{text} {entity}") });
        done(ask(d, "olga", "team", "remember", &params))["id"].as_str().unwrap().to_owned()
    };
    let the = |dir: &Path, who: &str, word: &str| send(dir, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": word, "limit": 9 } }))["recalled"]["facts"].as_array().unwrap().clone();
    let forget = |id: &str| done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    let commit = |why: &str| {
        run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qam", why]);
        send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    };
    put(d, "olga", "team", "diary", &format!("{PRIVATE}Dear diary.\n"));
    for name in ["dora", "erik", "frida"] {
        put(d, "olga", "team", &format!("people/{name}"), &format!("This is {name}, whom everybody in the town knows from the harbour.\n"));
    }
    fact("The ferry sinks.", "diary", "private");
    fact("Likes tea.", "people/dora", "world");
    fact("Plays chess.", "people/erik", "world");
    let hers = fact("Plays chess.", "people/frida", "world");
    in_git(d, "olga", "team", "Plays chess. people/frida");
    said(d, &["backup", "brain", "--to", "kept"]);
    run("cp", d, &["-r", "team", "lost"]);

    let local = |params: Value| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "move_page", "params": params })));
    let to = json!({ "slug": "diary", "source_id": "team", "to": "vault" });
    let with = |more: Value| {
        let mut all = to.clone();
        all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        all
    };
    let seen = local(with(json!({ "preview": true })));
    local(with(json!({ "expected_revision": seen["was"]["revision"], "request_id": "move" })));
    put(d, "olga", "vault", "after", "It's there by now.\n");
    in_git(d, "olga", "vault", "put after");
    assert!(run("git", &d.join("vault"), &["ls-tree", "--name-only", "main"]).contains("diary.md"));
    forget(the(d, "olga", "ferry")[0]["fact_id"].as_str().unwrap());
    run("git", &d.join("team"), &["mv", "people/dora.md", "people/dora-smith.md"]);
    commit("her name now");
    forget(the(d, "olga", "tea")[0]["fact_id"].as_str().unwrap());
    let page = d.join("team/people/erik.md");
    let text = std::fs::read_to_string(&page).unwrap();
    std::fs::write(&page, text.lines().filter(|l| !l.contains("chess")).map(|l| format!("{l}\n")).collect::<String>()).unwrap();
    commit("a row goes by hand");
    forget(&hers);
    assert_eq!(the(d, "olga", "chess"), [] as [Value; 0]);
    drop(running);

    // A Git that it was just running may still write there.
    std::fs::rename(d.join("team"), d.join("team-then")).unwrap();
    std::fs::rename(d.join("lost"), d.join("team")).unwrap();
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    let _running = serve(d);
    for who in ["olga", "bob"] {
        assert_eq!((the(d, who, "ferry"), the(d, who, "tea")), (vec![], vec![]), "{who}");
        let chess = the(d, who, "chess");
        assert!(chess.len() == 1 && chess[0]["entity_slug"] == "people/erik", "{who}: {chess:?}");
    }
    let since = &back["forgotten_since"];
    assert_eq!((&since["facts"], &since["facts_about"], &since["still_there"]), (&json!(3), &json!(["team/diary", "team/people/dora", "team/people/frida"]), &json!([])), "{back}");
    let perhaps = since["perhaps_forgotten"].as_array().unwrap();
    assert!(perhaps.len() == 1 && perhaps[0].as_str().unwrap().ends_with(" about team/people/erik"), "{back}");
}

/// A fact that is closed can have been forgotten, and a page can have the name that another one had.
#[test]
fn a_fact_that_the_living_brain_only_seems_to_have_is_forgotten_too() {
    let d = folder("seems");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    let fact = |text: &str, entity: &str| {
        let params = json!({ "fact": text, "provenance": "chat", "entity": entity, "visibility": "world", "source_id": "team", "request_id": format!("{text} {entity}") });
        done(ask(d, "olga", "team", "remember", &params))["id"].as_str().unwrap().to_owned()
    };
    let the = |who: &str, word: &str| send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": word, "limit": 9 } }))["recalled"]["facts"].as_array().unwrap().clone();
    let forget = |id: &str| done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    put(d, "olga", "team", "diary", &format!("{PRIVATE}Dear diary.\n"));
    let sinks = fact("The ferry sinks.", "diary");
    let red = fact("The boat is red.", "diary");
    let now = json!({ "fact": "The boat is green.", "provenance": "chat", "entity": "diary", "visibility": "world", "source_id": "team", "replaces": red, "request_id": "green" });
    done(ask(d, "olga", "team", "remember", &now));
    put(d, "olga", "team", "people/alice", "This is Alice, whom everybody in the town knows from the harbour.\n");
    in_git(d, "olga", "team", "put people/alice");
    run("git", &d.join("team"), &["mv", "people/alice.md", "people/alice-smith.md"]);
    run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qam", "her name now"]);
    send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    let hers = fact("Lives in Bergen.", "people/alice-smith");
    in_git(d, "olga", "team", "Lives in Bergen. people/alice-smith");
    // Closed ones, whose words somebody asked to forget in a private copy: of the first before the backup, of the second only since.
    let closed = |page: &str, text: &str, now: &str| {
        let id = fact(text, page);
        let now = json!({ "fact": now, "provenance": "chat", "entity": page, "visibility": "world", "source_id": "team", "replaces": id, "request_id": now });
        done(ask(d, "olga", "team", "remember", &now));
        id
    };
    let forget_a_copy = |page: &str, text: &str| {
        let copy = json!({ "fact": text, "provenance": "chat", "entity": page, "visibility": "private", "source_id": "team", "request_id": format!("copy {text}") });
        forget(done(ask(d, "olga", "team", "remember", &copy))["id"].as_str().unwrap());
    };
    let text_of = |slug: &str| done(ask(d, "olga", "team", "get_page", &json!({ "slug": slug, "source_id": "team", "include_content": true })))["content"].as_str().unwrap().to_owned();
    put(d, "olga", "team", "places/harbour", "What happened in the harbour.\n");
    let slow = closed("places/harbour", "The crane is slow.", "The crane is quick.");
    forget_a_copy("places/harbour", "The crane is slow.");
    done(ask(d, "olga", "team", "put_page", &json!({ "slug": "places/harbour", "content": format!("{PRIVATE}{}", text_of("places/harbour").split_once("---\n\n").map_or(text_of("places/harbour"), |t| t.1.to_owned())), "source_id": "team", "request_id": "hide", "force": true })));
    closed("people/alice-smith", "The clock is slow.", "The clock is quick.");
    said(d, &["backup", "brain", "--to", "kept"]);

    done(ask(d, "olga", "team", "put_page", &json!({ "slug": "people/alice", "content": "Another Alice, who came here a week ago.\n", "source_id": "team", "request_id": "another", "force": true })));
    fact("Lives in Bergen.", "people/alice");
    in_git(d, "olga", "team", "Lives in Bergen. people/alice");
    std::fs::write(d.join("team/.git/index.lock"), "").unwrap();
    forget(&hers);
    forget(&sinks);
    forget(&red);
    forget(&slow);
    forget_a_copy("people/alice-smith", "The clock is slow.");
    let check = || {
        for who in ["olga", "bob"] {
            let bergen = the(who, "Bergen");
            assert!(bergen.len() == 1 && bergen[0]["entity_slug"] == "people/alice", "{who}: {bergen:?}");
            assert_eq!(the(who, "ferry"), [] as [Value; 0], "{who}");
        }
        for (page, words, is) in [("diary", "The boat is red.", true), ("places/harbour", "The crane is slow.", true), ("people/alice-smith", "The clock is slow.", false)] {
            let text = text_of(page);
            let row = text.lines().find(|l| l.contains(words)).unwrap();
            assert_eq!(row.contains("forgotten:"), is, "{row}");
        }
    };
    check();
    drop(running);
    std::fs::remove_file(d.join("team/.git/index.lock")).unwrap();
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    let _running = serve(d);
    check();
    let since = &back["forgotten_since"];
    assert_eq!((&since["facts"], &since["facts_about"], &since["still_there"]), (&json!(4), &json!(["team/diary", "team/people/alice-smith", "team/places/harbour"]), &json!([])), "{back}");
    // The clock's own words are still there. Only a private copy was meant, which the answer says.
    let perhaps = since["perhaps_forgotten"].as_array().unwrap();
    assert!(perhaps.len() == 1 && perhaps[0].as_str().unwrap().ends_with(" about team/people/alice-smith"), "{back}");
}

/// A store that is made again from Git gives new numbers, so another fact with the same words can have the number that this one had.
#[test]
fn the_number_of_a_fact_says_nothing_in_a_store_that_was_made_again() {
    let d = folder("again");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    let fact = |text: &str, entity: &str, visibility: &str| {
        let params = json!({ "fact": text, "provenance": "chat", "visibility": visibility, "entity": entity, "source_id": "team", "request_id": format!("{text} {entity} {visibility}") });
        done(ask(d, "olga", "team", "remember", &params))["id"].as_str().unwrap().to_owned()
    };
    let the = |who: &str, word: &str| -> Vec<(String, String)> {
        let all = send(d, &json!({ "op": "recall", "caller": { "member": who }, "ask": { "grep": word, "limit": 9 } }));
        all["recalled"]["facts"].as_array().unwrap().iter().map(|f| (f["entity_slug"].as_str().unwrap().into(), f["fact_id"].as_str().unwrap().into())).collect()
    };
    let forget = |id: &str| done(ask(d, "olga", "team", "forget", &json!({ "id": id, "request_id": format!("forget {id}") })));
    for name in ["people/charlie", "people/alice", "dora"] {
        put(d, "olga", "team", name, &format!("This is {name}, whom everybody in the town knows from the harbour.\n"));
    }
    for name in ["people/charlie", "people/alice"] {
        fact("Lives in Bergen.", name, "world");
        in_git(d, "olga", "team", &format!("Lives in Bergen. {name} world"));
    }
    fact("Plays the violin.", "dora", "world");
    in_git(d, "olga", "team", "Plays the violin. dora world");
    said(d, &["backup", "brain", "--to", "kept"]);
    run("git", &d.join("team"), &["mv", "dora.md", "people/dora.md"]);
    run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qam", "to the people"]);
    drop(running);
    let number = |who: &str| {
        let brain = gbrain_query::brain::Brain::open(&d.join("brain")).unwrap();
        let all = brain.records.now().unwrap().from_facts(|f| f.subject.clone()).unwrap();
        all.into_iter().flatten().find(|f| f.1 == who).unwrap().0
    };
    let charlie = number("people/charlie");
    std::fs::remove_file(d.join("brain/records.redb")).unwrap();
    assert_eq!(number("people/alice"), charlie, "it's a test only if one has the number of the other");
    let running = serve(d);
    send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    let copy = fact("Plays the violin.", "people/dora", "private");
    forget(&copy);
    std::fs::write(d.join("team/.git/index.lock"), "").unwrap();
    forget(&the("olga", "Bergen").into_iter().find(|f| f.0 == "people/charlie").unwrap().1);
    drop(running);
    std::fs::remove_file(d.join("team/.git/index.lock")).unwrap();

    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    let _running = serve(d);
    for who in ["olga", "bob"] {
        let (bergen, violin) = (the(who, "Bergen"), the(who, "violin"));
        assert!(bergen.len() == 1 && bergen[0].0 == "people/alice", "{who}: {bergen:?}");
        assert!(violin.len() == 1 && violin[0].0 == "people/dora", "{who}: {violin:?}");
    }
    let since = &back["forgotten_since"];
    assert_eq!((&since["facts_about"], &since["perhaps_forgotten"]), (&json!(["team/people/charlie"]), &json!([])), "{back}");
}

/// Numbers that a restored brain gives aren't those that were given after the backup was made: a purge is noted under one.
#[test]
fn a_purge_from_before_a_restore_hits_no_later_page() {
    let d = folder("numbers");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    let running = serve(d);
    put(d, "olga", "team", "first", "The first page.\n");
    in_git(d, "olga", "team", "put first");
    said(d, &["backup", "brain", "--to", "kept"]);
    for name in ["a", "b"] {
        std::fs::write(d.join(format!("team/{name}.md")), format!("---\ntitle: {name}\n---\n\nThe text of {name}.\n")).unwrap();
    }
    run("git", &d.join("team"), &["add", "a.md", "b.md"]);
    run("git", &d.join("team"), &["-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qm", "two"]);
    let sync = || send(d, &json!({ "op": "sync", "source": "team", "pull": false }));
    sync();
    let purge = |slug: &str| done(send(d, &json!({ "op": "do", "caller": { "local": true }, "key": { "program": "gbrain" }, "name": "delete_page", "params": { "slug": slug, "source_id": "team", "force": true, "purge": true, "request_id": format!("purge {slug}") } })));
    purge("a");
    drop(running);
    said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    let running = serve(d);
    sync();
    said(d, &["backup", "brain", "--to", "kept"]);
    put(d, "olga", "team", "c", "The text of c.\n");
    in_git(d, "olga", "team", "put c");
    purge("c");
    drop(running);
    let back = said(d, &["restore", "brain", "--from", "kept", "--replace"]);
    assert_eq!(back["forgotten_since"]["pages"], json!([]), "{back}");
    let _running = serve(d);
    let get = |slug: &str| ask(d, "olga", "team", "get_page", &json!({ "slug": slug, "source_id": "team" }));
    assert!(get("b")["answer"].is_object() && get("a")["refused"].is_object() && get("c")["refused"].is_object(), "{} {} {}", get("a"), get("b"), get("c"));
}

/// The brain that was there is somewhere, also if it can't get the name that it should.
#[test]
fn a_restore_that_ends_halfway_leaves_the_brain_that_was_there() {
    let d = folder("halfway");
    let d = &d.0;
    repository(d, "team");
    brain(d, &[("team", "team")]);
    said(d, &["backup", "brain", "--to", "kept"]);
    // There is room for the name of the folder that is being made, and none for that of the one to be kept.
    let long = "b".repeat(235);
    std::fs::rename(d.join("brain"), d.join(&long)).unwrap();
    std::fs::write(d.join(&long).join("mine"), "mine").unwrap();
    assert!(!tried(PROGRAM, d, &["restore", &long, "--from", "kept", "--replace"]).status.success());
    assert_eq!(std::fs::read_to_string(d.join(&long).join("mine")).unwrap(), "mine");
    assert!(!d.join(format!(".{long}.restoring")).exists());
    std::fs::rename(d.join(&long), d.join("brain")).unwrap();
    let _running = serve(d);
}
