//! Serves one brain to the gbrain command on the same machine.
//!
//! `serve <dir>` answers on `<dir>/engine.sock`, which only the owner of the folder can open. Every line in is one request, every line out
//! its answer. The caller is what the gbrain command has verified: whoever can open the socket can read the files too.

#![forbid(unsafe_code)]

use gbrain_query::Ask;
use gbrain_query::brain::{Brain, Embeddings};
use gbrain_query::embed::{Made, Turn, Which};
use gbrain_query::{backup, gate, links};
use gbrain_query::recall::Recall;
use gbrain_records::access::Caller;
use gbrain_records::backups::Room;
use gbrain_records::rows::Change;
use gbrain_records::store::{Error, Result};
use gbrain_save::commands::Key;
use gbrain_sources::Place;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{File, Permissions};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

const USAGE: &str = "gbrain-engine create <dir> --columns <json> [--sources <file>]       a new brain; {\"name\": dimensions} of its embeddings.
       The file lists the repositories its pages are in: [{\"source\": name, \"root\": folder, \"branch\": name, \"push\": \"never\", \"usual\" or {\"to\": remote}}]
gbrain-engine serve <dir> [--idle-seconds <n>]
gbrain-engine load <dir> --changes <file> --vectors <file>       also while the brain is served
gbrain-engine status <dir>       what is indexed, and how each source is doing with Git
gbrain-engine waiting <dir>       how many pages and vectors are saved, indexed and still waiting
gbrain-engine finish <dir>       returns once all of them are indexed, and fails with their names if any can't be
gbrain-engine stop <dir>       returns once it has stopped
gbrain-engine copy <dir>       makes a brain from the lines on its input, or goes on with one that was begun
gbrain-engine change <dir>       brings a copy that nobody uses yet up to date with the lines on its input
gbrain-engine compare <dir>       says in what the brain differs from the lines on its input
gbrain-engine compare-some <dir>       the same for the pages and facts on its input alone
gbrain-engine count-copy <dir>      how many rows of each kind a copy has
gbrain-engine tidy-copy <dir>       makes a copy's own repositories forget what they had before it was brought up to date
gbrain-engine back <dir>       says what isn't as it was copied, asked line by line, and closes the brain once the other one has it
gbrain-engine leave <dir>       returns once nobody has a brain open that somebody went back from, also none that began to open it before
gbrain-engine backup <dir> --to <folder>       the whole brain, also while it's served. Only what is new since the last one takes room, and the last 7 stay
gbrain-engine backups <folder>       which there are
gbrain-engine restore <dir> --from <folder> [--at <name>] [--replace]       makes the brain again in a new folder, from the newest backup or that one, or in the place of the one that is there
gbrain-engine restore <dir> --from <file> --columns <json> --sources <file>       the same from a backup of the older kind, one file, and the repositories
gbrain-engine version";
const LINE_MOST: u64 = 64 << 20;
const SOCKET: &str = "engine.sock";
/// The exit code when another engine has the brain: worth another try.
const BRAIN_IN_USE: i32 = 75;
/// An engine that doesn't stop by then is somebody's to stop.
const LEAVES_WITHIN: Duration = Duration::from_secs(30);
/// The exit code when the disk is too full to open the brain.
const DISK_FULL: i32 = 74;
/// The exit code when a later release may have written what this one can't read: the later program is worth a try.
const BRAIN_NEWER: i32 = 76;
const FULL: &str = "The disk with the brain is full, so nothing can be saved there. What was confirmed is safe.";
/// What a start may need of it.
const ROOM: usize = 4 << 20;
const ROOM_FILE: &str = ".room";
const ROOM_EVERY: Duration = Duration::from_secs(2);
/// An engine that can't write stays this long all the same, so people can read when a start doesn't help.
const STAYS: Duration = Duration::from_secs(10);
const CANT_WRITE: &str = "The disk with the brain didn't take what was written last, so nothing can be saved for some seconds. What was confirmed is safe.";
/// One at a time tries whether there is room, and the program doesn't end meanwhile and leave the file.
static TRYING: Mutex<()> = Mutex::new(());
const NEXT_BACKUPS: &str = "This brain's own backups need another file than the one it was restored from. `gbrain-engine backup` leaves that one alone, because the machine it's from may still write to it.";
const PROTOCOL: u32 = 1;
const TICK: Duration = Duration::from_millis(500);
const FLUSH_SAVES: u64 = 1000;
const FLUSH_AFTER: Duration = Duration::from_secs(10);

/// Who asks. Without one, or with an empty one, it is nobody in particular.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Who {
    local: bool,
    member: Option<String>,
    /// He wants to hear of these sources alone.
    only: Option<BTreeSet<String>>,
    /// Nothing that is marked private, not even what is his.
    open: bool,
    /// With `open`: the brain's owner gets it all the same.
    but_the_owner: bool,
}

impl Who {
    fn caller(&self, brain: &Brain) -> Caller {
        let he = Caller { open: self.open, but_the_owner: self.but_the_owner, ..self.whoever(brain) };
        match &self.only {
            Some(only) => he.only(only),
            None => he,
        }
    }
    fn check(&self, brain: &Brain) -> Result<()> {
        self.only.as_ref().map_or(Ok(()), |only| brain.check_only(&self.whoever(brain), only))
    }
    fn whoever(&self, brain: &Brain) -> Caller {
        match self {
            Self { member: Some(member), .. } => Caller::member(member),
            Self { local: true, .. } => Caller::local(),
            _ => brain.unnamed(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Query {
        #[serde(default)]
        caller: Who,
        ask: Box<Ask>,
    },
    /// What is remembered.
    Recall {
        #[serde(default)]
        caller: Who,
        ask: Recall,
    },
    /// What links where.
    Links {
        #[serde(default)]
        caller: Who,
        ask: links::Ask,
    },
    /// A command with which somebody reads or saves a page or a fact.
    Do {
        #[serde(default)]
        caller: Who,
        #[serde(default)]
        key: Key,
        name: String,
        #[serde(default)]
        params: Value,
    },
    Save {
        change: Box<Change>,
        #[serde(default)]
        embeddings: Embeddings,
    },
    /// Erases the page of this name.
    Purge {
        source: String,
        slug: String,
    },
    Status,
    /// Which program answers. The gbrain of a later release stops it and starts its own.
    Version,
    /// Whether a member is in the brain, before anything is done for him.
    Knows {
        caller: Who,
    },
    /// Every source, and how it's doing.
    Sources,
    /// Follows one more repository. Without `open` only the brain's owner reads it.
    AddSource {
        place: Place,
        open: bool,
        #[serde(default)]
        is_older: bool,
    },
    /// Hides one or shows it again, opens it to everybody in the brain or keeps it to the owner.
    ChangeSource {
        source: String,
        archived: Option<bool>,
        open: Option<bool>,
    },
    /// What a service filled a source with.
    Filled {
        source: String,
        of: Vec<String>,
        #[serde(default)]
        with: Vec<String>,
        /// Also how the oldest record of each page begins.
        #[serde(default)]
        lead: bool,
        slug: Option<String>,
    },
    /// Whether these were purged.
    Purged {
        source: String,
        hashes: Vec<String>,
    },
    /// Older texts of a page, the newest first.
    SavedText {
        source: String,
        slug: String,
        /// So many of them are known already.
        #[serde(default)]
        back: usize,
    },
    /// Takes in what is new in the repositories, and with `pull` in their remotes.
    Sync {
        source: Option<String>,
        pull: bool,
    },
    Waiting,
    /// The next passages without an embedding, for the one connection whose turn it is until nothing is left or it closes.
    Unembedded {
        column: String,
        most: usize,
        #[serde(default)]
        skip: HashSet<Which>,
    },
    Backup {
        to: PathBuf,
    },
    /// How many there are.
    Left {
        column: String,
    },
    Embedded {
        column: String,
        made: Vec<Made>,
    },
    Finish,
    /// In a copy: what isn't as it was copied, after this number.
    Changed {
        #[serde(default)]
        after: u64,
        most: usize,
    },
    Stop,
}

/// One line of a file to load: a change, and for a page the SHA-256 of what was embedded for each of its chunks. Or a page to purge.
/// A file can't know the numbers that facts will get, so a fact may have a `label`, and a later one `replaces` those of the labels it names.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, untagged)]
enum Line {
    Change {
        change: Box<Change>,
        #[serde(default)]
        embedded: Vec<Option<String>>,
        label: Option<String>,
        #[serde(default)]
        replaces: Vec<String>,
    },
    Purge {
        purge: Name,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Name {
    source: String,
    slug: String,
}

#[derive(Debug, Deserialize)]
struct Vector {
    sha256: String,
    vector: Vec<f32>,
}

const FROM_THE_BACKUP_HERE: &str = "Who is in and who reads which source are as they were when the backup was made. If the owner has taken access from somebody since, he has to do it again, before anybody else connects. What was purged, forgotten or made private here since stays so. The repositories stay at their newest commits. Whatever else was saved since and no repository has is only in the old folder, under `was_there`.";
const FROM_THE_BACKUP: &str = "Who is in, who reads which source and what was purged are as they were when the backup was made. If the owner has taken access from somebody or purged something since, he has to do it again, before anybody else connects.";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&args) {
        let said = failure(&e);
        eprintln!("{said}");
        std::process::exit(match said["error"]["code"].as_str() {
            Some("brain_in_use") => BRAIN_IN_USE,
            Some("disk_full") => DISK_FULL,
            Some("brain_newer" | "list_unreadable") => BRAIN_NEWER,
            _ => 1,
        });
    }
}

fn run(args: &[String]) -> Result<()> {
    let named = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .map(String::as_str)
    };
    let need = |name: &str| {
        named(name).ok_or_else(|| Error::Refused(format!("usage: {name} is missing\n{USAGE}")))
    };
    match (args.first().map(String::as_str), args.get(1)) {
        (Some("version"), None) => println!("{}", engine()),
        (Some("create"), Some(dir)) => {
            let (dir, columns) = (Path::new(dir), serde_json::from_str(need("--columns")?)?);
            match named("--sources") {
                None => Brain::create(dir, &columns)?,
                Some(file) => Brain::following(dir, &columns, &serde_json::from_slice::<Vec<Place>>(&std::fs::read(file)?)?)?,
            };
            println!("{}", json!({ "created": dir }));
        }
        (Some("serve"), Some(dir)) => {
            let idle = named("--idle-seconds")
                .map(|s| {
                    s.parse()
                        .map_err(|_| Error::Refused("usage: --idle-seconds takes a number".into()))
                })
                .transpose()?;
            let dir = Path::new(dir);
            serve(dir, idle.unwrap_or(0)).map_err(|e| match e {
                Error::Io(_) | Error::Storage(_) if says_full(room(dir)) => Error::Refused(format!("disk_full: {FULL}")),
                e => e,
            })?;
        }
        (Some("back"), Some(dir)) => {
            gbrain_query::back::back(
                Path::new(dir),
                std::io::stdin().lock(),
                &mut std::io::stdout().lock(),
            )?;
        }
        (Some("leave"), Some(dir)) => {
            let (dir, until) = (Path::new(dir), Instant::now() + LEAVES_WITHIN);
            let busy = || Error::Refused("brain_in_use: its engine doesn't stop".into());
            gbrain_query::back::leave(dir, || {
                let left = until.checked_duration_since(Instant::now()).filter(|l| !l.is_zero()).ok_or_else(busy)?;
                let Ok(running) = UnixStream::connect(dir.join(SOCKET)) else {
                    return Ok(());
                };
                running.set_read_timeout(Some(left))?;
                // It may be gone before it answers, and the next look shows that.
                let _ = send(&running, &json!({ "op": "stop" })).and_then(|_| Ok((&running).read_to_end(&mut Vec::new())?));
                Ok(())
            })?;
            println!("{}", json!({ "left": dir }));
        }
        (Some("backup"), Some(dir)) => {
            let to = std::path::absolute(need("--to")?)?;
            println!("{}", with(Path::new(dir), |ask| ask(&json!({ "op": "backup", "to": to })))?);
        }
        (Some("backups"), Some(from)) => println!("{}", backup::list(Path::new(from))?),
        (Some("restore"), Some(dir)) if Path::new(need("--from")?).is_dir() => {
            let make = if args.iter().any(|a| a == "--replace") { backup::replace } else { backup::restore };
            let (brain, mut said) = make(Path::new(need("--from")?), named("--at"), Path::new(dir))?;
            let missing = brain.columns().keys().map(|c| Ok((c.clone(), brain.left(c)?))).collect::<Result<BTreeMap<_, _>>>()?;
            said["embeddings_missing"] = json!(missing);
            said["status"] = brain.status()?;
            said["from_the_backup"] = if said["forgotten_since"].is_null() { FROM_THE_BACKUP } else { FROM_THE_BACKUP_HERE }.into();
            println!("{said}");
        }
        (Some("restore"), Some(dir)) => {
            let (columns, places) = (serde_json::from_str(need("--columns")?)?, serde_json::from_slice::<Vec<Place>>(&std::fs::read(need("--sources")?)?)?);
            let brain = Brain::restored(Path::new(dir), &columns, &places, Path::new(need("--from")?))?;
            brain.flush()?;
            // Private pages and saves of such a source are here, and the rest of it isn't.
            let elsewhere: Vec<_> = brain.records.engine().store.newest().access.sources.iter().map(|s| s.id.clone()).filter(|id| places.iter().all(|p| p.source != *id)).collect();
            let missing = brain.columns().keys().map(|c| Ok((c.clone(), brain.left(c)?))).collect::<Result<BTreeMap<_, _>>>()?;
            let mut said = json!({ "restored": dir, "sources_without_a_repository": elsewhere, "embeddings_missing": missing, "status": brain.status()?, "from_the_backup": FROM_THE_BACKUP, "next_backups": NEXT_BACKUPS });
            if let Some(most) = missing.values().max_by_key(|l| l.passages).filter(|l| l.passages > 0) {
                said["notice"] = format!(
                    "Passages without an embedding: {}, about {} tokens. They are found only by their words until they have one. `gbrain embed --dry-run` says what making them costs, and `gbrain embed` makes them. \
                     If you have the folder `search` of the old brain, you needn't pay: remove {}, make it again with only `search` in it, and restore once more.",
                    most.passages, most.bytes.div_ceil(4), dir
                ).into();
            }
            println!("{said}");
        }
        (Some("stop"), Some(dir)) => {
            let stopped = if let Ok(running) = UnixStream::connect(Path::new(dir).join(SOCKET)) {
                send(&running, &json!({ "op": "stop" }))?;
                (&running).read_to_end(&mut Vec::new())?;
                true
            } else {
                false
            };
            println!("{}", json!({ "stopped": stopped }));
        }
        (Some("load"), Some(dir)) => {
            let dir = Path::new(dir);
            let (changes, vectors) = (need("--changes")?, need("--vectors")?);
            let done = with(dir, |ask| {
                let mut purged = false;
                let done = load(changes, vectors, ask, &mut purged);
                let mut done = done?;
                if purged {
                    // Nobody finds it any more, and whoever has the files still can.
                    done["still_in"] = json!(gbrain_records::engine::STILL_IN);
                }
                Ok(done)
            })?;
            println!("{done}");
        }
        (Some("copy"), Some(dir)) => {
            gbrain_query::copy::copy(
                Path::new(dir),
                std::io::stdin().lock(),
                &mut std::io::stdout().lock(),
            )?;
        }
        (Some("change"), Some(dir)) => {
            gbrain_query::copy::change(
                Path::new(dir),
                std::io::stdin().lock(),
                &mut std::io::stdout().lock(),
            )?;
        }
        (Some("compare-some"), Some(dir)) => {
            gbrain_query::copy::compare_some(
                Path::new(dir),
                std::io::stdin().lock(),
                &mut std::io::stdout().lock(),
            )?;
        }
        (Some("count-copy"), Some(dir)) => {
            println!("{}", gbrain_query::copy::counted(Path::new(dir))?);
        }
        (Some("tidy-copy"), Some(dir)) => {
            gbrain_query::copy::tidy(Path::new(dir))?;
            println!("{}", json!({ "tidy": true }));
        }
        (Some("compare"), Some(dir)) => {
            gbrain_query::copy::compare(
                Path::new(dir),
                std::io::stdin().lock(),
                &mut std::io::stdout().lock(),
            )?;
        }
        (Some(op @ ("waiting" | "finish" | "status")), Some(dir)) => {
            println!("{}", with(Path::new(dir), |ask| ask(&json!({ "op": op })))?);
        }
        _ => return Err(Error::Refused(format!("usage:\n{USAGE}"))),
    }
    Ok(())
}

/// Which program this is. It goes out with every answer.
fn engine() -> Value {
    json!({ "name": "gbrain-engine", "release": env!("GBRAIN_RELEASE"), "version": env!("CARGO_PKG_VERSION"), "commit": env!("GBRAIN_ENGINE_COMMIT"), "protocol": PROTOCOL })
}

fn failure(e: &Error) -> Value {
    match e {
        Error::Refused(why) => {
            let (code, message) = why.split_once(": ").unwrap_or((why, why));
            json!({ "error": { "code": code, "message": message } })
        }
        Error::Io(e) => json!({ "error": { "code": "io", "message": e.to_string() } }),
        Error::Storage(why) => json!({ "error": { "code": "storage", "message": why } }),
    }
}

/// Works through the engine that has the brain open, or opens it for as long as the work takes.
fn with(dir: &Path, work: impl FnOnce(&dyn Fn(&Value) -> Result<Value>) -> Result<Value>) -> Result<Value> {
    if let Ok(running) = UnixStream::connect(dir.join(SOCKET)) {
        return work(&|request| send(&running, request));
    }
    let brain = Brain::open(dir)?;
    let done = work(&|request| act(&brain, dir, serde_json::from_value(request.clone())?, &mut None))?;
    brain.flush()?;
    Ok(done)
}

/// Asks the engine that has the brain open.
fn send(mut running: &UnixStream, request: &Value) -> Result<Value> {
    running.write_all(format!("{request}\n").as_bytes())?;
    let mut reply = String::new();
    BufReader::new(running).read_line(&mut reply)?;
    let reply: Value = serde_json::from_str(&reply)?;
    match &reply["error"] {
        Value::Null => Ok(reply),
        e => Err(Error::Refused(format!(
            "{}: {}",
            e["code"].as_str().unwrap_or_default(),
            e["message"].as_str().unwrap_or_default()
        ))),
    }
}

/// Loads the lines as they are: the same chunks, the same embeddings. A line that can't be saved, or whose embedding isn't in the file, stops
/// the load, and what was saved before it stays. Says of each purge what went with it.
fn load(changes: &str, vectors: &str, ask: &dyn Fn(&Value) -> Result<Value>, purged: &mut bool) -> Result<Value> {
    let status = ask(&json!({ "op": "status" }))?;
    let columns = status["status"]["columns"].as_object();
    let mut columns = columns.into_iter().flat_map(|c| c.keys());
    let (Some(column), None) = (columns.next(), columns.next()) else {
        return Err(Error::Refused(
            "one_column: a load fills one embedding column".into(),
        ));
    };
    let mut known = HashMap::new();
    for line in BufReader::new(File::open(vectors)?).lines() {
        let v: Vector = serde_json::from_str(&line?)?;
        known.insert(v.sha256, v.vector);
    }
    let (mut done, mut embedded, mut without) = (0u64, 0u64, 0u64);
    let mut facts: HashMap<String, u64> = HashMap::new();
    for (at, line) in BufReader::new(File::open(changes)?).lines().enumerate() {
        let bad = |why: String| Error::Refused(format!("bad_line: line {}: {why}", at + 1));
        let mut labelled = None;
        let request = match serde_json::from_str(&line?).map_err(|e| bad(e.to_string()))? {
            Line::Purge { purge } => {
                json!({ "op": "purge", "source": purge.source, "slug": purge.slug })
            }
            Line::Change {
                mut change,
                embedded: hashes,
                label,
                replaces,
            } => {
                labelled = label;
                *purged |= change.is_purge();
                if !replaces.is_empty() {
                    let old = replaces
                        .iter()
                        .map(|l| {
                            facts
                                .get(l)
                                .copied()
                                .ok_or_else(|| bad(format!("no fact labelled {l}")))
                        })
                        .collect::<Result<_>>()?;
                    let Change::ReplaceFact { replaces, .. } = &mut *change else {
                        return Err(bad("only ReplaceFact can replace facts".into()));
                    };
                    *replaces = old;
                }
                let chunks = if let Change::PutPage { chunks, .. } = change.plain() {
                    chunks.len()
                } else {
                    0
                };
                if !hashes.is_empty() && hashes.len() != chunks {
                    return Err(bad(format!(
                        "{} embeddings for {chunks} chunks",
                        hashes.len()
                    )));
                }
                let mut found: Vec<(u32, &Vec<f32>)> = Vec::new();
                for (n, hash) in (0..).zip(&hashes) {
                    if let Some(hash) = hash {
                        found.push((
                            n,
                            known
                                .get(hash)
                                .ok_or_else(|| bad(format!("no embedding {hash}")))?,
                        ));
                    }
                }
                embedded += found.len() as u64;
                without += (chunks - found.len()) as u64;
                let embeddings = if found.is_empty() {
                    json!({})
                } else {
                    json!({ column: found })
                };
                json!({ "op": "save", "change": change, "embeddings": embeddings })
            }
        };
        let saved = ask(&request).map_err(|e| bad(failure(&e)["error"]["message"].to_string()))?;
        if request["op"] == "purge" {
            *purged = true;
            println!("{saved}");
        }
        if let Some(label) = labelled {
            let fact = saved["saved"]["fact"].as_u64();
            facts.insert(label, fact.ok_or_else(|| bad("only a fact has a label".into()))?);
        }
        done += 1;
    }
    Ok(json!({ "changes": done, "chunks_embedded": embedded, "chunks_without_embedding": without }))
}

/// When the last request ended, how many run, and how many connections there are.
struct Activity {
    started: Instant,
    last: AtomicU64,
    open: AtomicUsize,
}

/// The socket, which nobody but the owner of the folder can open.
fn listen(dir: &Path) -> Result<(UnixListener, PathBuf)> {
    let socket = dir.join(SOCKET);
    let _ = std::fs::remove_file(&socket);
    // Made in a folder that nobody else can enter, and moved here once only its owner can open it: a connection made before that would stay.
    let making = dir.join(".engine");
    let _ = std::fs::remove_dir_all(&making);
    std::fs::DirBuilder::new().mode(0o700).create(&making)?;
    let made = making.join("s");
    let listener = UnixListener::bind(&made)?;
    std::fs::set_permissions(&made, Permissions::from_mode(0o600))?;
    std::fs::rename(&made, &socket)?;
    std::fs::remove_dir(&making)?;
    Ok((listener, socket))
}

fn serve(dir: &Path, idle: u64) -> Result<()> {
    // Of an engine that was killed.
    let _ = std::fs::remove_file(dir.join(ROOM_FILE));
    // The store locks its file, so past this line no other engine has this brain, and a socket still there is a dead one's.
    let brain = Brain::open(dir)?;
    let (listener, socket) = listen(dir)?;
    let socket = Socket {
        file: std::fs::symlink_metadata(&socket)?.ino(),
        path: socket,
    };
    // Whoever gives this brain up says so first and then stops the engine that listens. One that wasn't listening yet sees it here.
    gbrain_query::copy::is_ready(dir)?;
    let activity = Activity {
        started: Instant::now(),
        last: AtomicU64::new(0),
        open: AtomicUsize::new(0),
    };
    println!("{}", json!({ "ready": true, "protocol": PROTOCOL }));
    std::io::stdout().flush()?;
    std::thread::scope(|threads| {
        let (brain, activity, socket) = (&brain, &activity, &socket);
        // A file that can't be read shows in the answers of the searches that need it.
        threads.spawn(|| drop(brain.indexes.read_ahead()));
        // Until a flush the log and the memory grow with every save, and the next start has more to do.
        threads.spawn(move || {
            let mut flushed = Instant::now();
            loop {
                std::thread::sleep(TICK);
                // What others have committed.
                if let Err(e) = brain.index_changed() {
                    eprintln!("{}", failure(&e));
                }
                let waiting = brain.unflushed.load(SeqCst);
                if waiting >= FLUSH_SAVES || waiting > 0 && flushed.elapsed() >= FLUSH_AFTER {
                    if let Err(e) = brain.flush() {
                        eprintln!("{}", failure(&e));
                    }
                    flushed = Instant::now();
                }
            }
        });
        // What a write that failed has left is known after the next start, and that needs room itself. Until there is some, people can still read.
        threads.spawn(move || {
            loop {
                std::thread::sleep(ROOM_EVERY);
                if brain.records.engine().stopped() && activity.started.elapsed() >= STAYS && room(dir).is_ok() {
                    stop(brain, socket);
                }
            }
        });
        threads.spawn(move || {
            loop {
                std::thread::sleep(TICK);
                let since = activity
                    .started
                    .elapsed()
                    .as_secs()
                    .saturating_sub(activity.last.load(SeqCst));
                if idle > 0 && activity.open.load(SeqCst) == 0 && since >= idle {
                    stop(brain, socket);
                }
            }
        });
        for connection in listener.incoming() {
            let Ok(connection) = connection else { continue };
            activity.open.fetch_add(1, SeqCst);
            threads.spawn(move || {
                let _ = answer(brain, dir, connection, socket, activity.started);
                activity
                    .last
                    .store(activity.started.elapsed().as_secs(), SeqCst);
                activity.open.fetch_sub(1, SeqCst);
            });
        }
    });
    Ok(())
}

/// Where the socket is, and which file it is. The folder may have been replaced, and then the socket there is another engine's.
struct Socket {
    path: PathBuf,
    file: u64,
}

/// Every save it confirmed is on disk in the log. The flush only saves the next start some work.
fn stop(brain: &Brain, socket: &Socket) -> ! {
    if std::fs::symlink_metadata(&socket.path).is_ok_and(|m| m.ino() == socket.file) {
        let _ = std::fs::remove_file(&socket.path);
    }
    let done = brain.flush();
    let _trying = TRYING.lock();
    std::process::exit(i32::from(done.is_err()));
}

/// Whether a file of some size can be written beside the brain.
fn room(dir: &Path) -> std::io::Result<()> {
    let _trying = TRYING.lock();
    let at = dir.join(ROOM_FILE);
    let written = File::create(&at).and_then(|mut f| f.write_all(&vec![1; ROOM]).and_then(|()| f.sync_all()));
    let _ = std::fs::remove_file(&at);
    written
}
fn says_full(tried: std::io::Result<()>) -> bool {
    tried.is_err_and(|e| matches!(e.kind(), ErrorKind::StorageFull | ErrorKind::QuotaExceeded))
}

fn answer(brain: &Brain, dir: &Path, connection: UnixStream, socket: &Socket, started: Instant) -> std::io::Result<()> {
    let mut out = connection.try_clone()?;
    let mut lines = BufReader::new(connection);
    let mut turn = None;
    loop {
        let mut line = Vec::new();
        if lines
            .by_ref()
            .take(LINE_MOST)
            .read_until(b'\n', &mut line)?
            == 0
            || line.last() != Some(&b'\n')
        {
            return Ok(());
        }
        let request = serde_json::from_slice::<Request>(&line)
            .map_err(|e| Error::Refused(format!("bad_request: {e}")));
        let stopping = matches!(request, Ok(Request::Stop));
        let mut reply = request
            .and_then(|r| act(brain, dir, r, &mut turn))
            .unwrap_or_else(|e| failure(&e));
        if brain.records.engine().stopped() && (reply["refused"]["code"] == "internal_error" || reply["error"]["code"] == "storage") {
            // The next engine knows whether it was saved, and whoever asks again with the same id hears it from there.
            let tried = room(dir);
            if tried.is_ok() && started.elapsed() >= STAYS {
                stop(brain, socket);
            }
            let full = says_full(tried);
            let at = if reply["refused"].is_object() { "refused" } else { "error" };
            let why = reply[at]["message"].as_str().unwrap_or_default();
            reply[at]["message"] = if full { FULL.into() } else { format!("{CANT_WRITE} ({why})").into() };
            if at == "error" {
                reply[at]["code"] = if full { "disk_full" } else { "cant_write" }.into();
            } else {
                reply[at]["suggestion"] = "Make room on that disk, then try again with the same request_id. It is saved once at most.".into();
            }
        }
        let mut reply = serde_json::to_vec(&reply)?;
        reply.push(b'\n');
        out.write_all(&reply)?;
        if stopping {
            stop(brain, socket);
        }
    }
}

fn act<'a>(brain: &'a Brain, dir: &Path, request: Request, turn: &mut Option<Turn<'a>>) -> Result<Value> {
    Ok(match request {
        Request::Query {
            caller,
            ask,
        } => {
            caller.check(brain)?;
            let (caller, answer) = brain.search().query_as(|| caller.caller(brain), &ask)?;
            let known = gate::knows(brain.records.store(), &caller);
            json!({ "engine": engine(), "caller_known": known, "took_us": answer.took, "answer": answer })
        }
        Request::Recall { caller, ask } => {
            caller.check(brain)?;
            let (caller, recalled) = brain.recall(|| caller.caller(brain), &ask)?;
            let known = gate::knows(brain.records.store(), &caller);
            json!({ "engine": engine(), "caller_known": known, "recalled": recalled })
        }
        Request::Links { caller, ask } => {
            caller.check(brain)?;
            let (caller, told) = brain.links(|| caller.caller(brain), &ask)?;
            let known = gate::knows(brain.records.store(), &caller);
            json!({ "engine": engine(), "caller_known": known, "told": told })
        }
        Request::Do { caller, key, name, params } => {
            caller.check(brain)?;
            let mut said = brain.command(caller.caller(brain), key, &name, &params)?;
            said["engine"] = engine();
            said
        }
        Request::Knows { caller } => {
            caller.check(brain)?;
            json!({ "caller_known": gate::knows(brain.records.store(), &caller.caller(brain)) })
        }
        Request::Save { change, embeddings } => {
            json!({ "saved": brain.save(&change, &embeddings)? })
        }
        Request::Purge { source, slug } => {
            serde_json::to_value(brain.purge(&source, &slug)?)?
        }
        Request::Sources => json!({ "sources": brain.all_sources()? }),
        Request::AddSource { place, open, is_older } => brain.add_source(dir, &place, open, is_older)?,
        Request::ChangeSource { source, archived, open } => brain.change_source(&source, archived, open)?,
        Request::Filled { source, of, with, lead, slug } => json!({ "filled": brain.filled(&source, &of, &with, lead, slug.as_deref())? }),
        Request::Purged { source, hashes } => json!({ "purged": brain.were_purged(&source, &hashes)? }),
        Request::SavedText { source, slug, back } => json!({ "saved": brain.saved_text(&source, &slug, back)? }),
        Request::Sync { source, pull } => json!({ "synced": brain.sync(source.as_deref(), pull)? }),
        Request::Waiting => json!({ "waiting": brain.waiting()? }),
        Request::Unembedded { column, most, skip } => match brain.unembedded(&column, most, &skip, turn)? {
            // What the model makes of them couldn't be kept, and would be paid for again.
            Some(passages) if !passages.is_empty() && (brain.records.engine().stopped() || says_full(room(dir))) => return Err(Error::Refused(format!("disk_full: {FULL}"))),
            Some(passages) => json!({ "passages": passages }),
            None => json!({ "busy": true }),
        },
        Request::Backup { to } if !to.is_file() => brain.back_up_into(dir, &to, backup::KEEP, Room::Usual, env!("GBRAIN_RELEASE"))?,
        // Of the older kind: somebody's script writes it anew.
        Request::Backup { to } => {
            brain.back_up(&to)?;
            let mut said = json!({ "backed_up": to, "bytes": std::fs::metadata(&to)?.len() });
            let status = brain.status()?;
            let sources = status["sources"].as_object().into_iter().flatten();
            let only_here: Vec<_> = sources.filter(|s| s.1["pushes"] == false || !s.1["not_pushed_because"].is_null()).map(|s| s.0).collect();
            if !only_here.is_empty() {
                said["commits_only_on_this_machine"] = json!({
                    "sources": only_here,
                    "why": "GBrain doesn't push the commits of these sources, and they aren't in this file. If this machine is lost, whatever nobody pushed or copied is lost with it. Push after each backup.",
                });
            }
            let most = brain.embeddings();
            if most > 0 {
                said["embeddings_not_in_it"] = most.into();
                said["notice"] = format!(
                    "The {most} embeddings aren't in this file. After a restore they have to be made again, which costs time, and money with a paid model. \
                     To keep them, copy the folder {} too, while the engine is stopped (`gbrain-engine stop {}`).",
                    dir.join("search").display(), dir.display()
                ).into();
            }
            said
        }
        Request::Left { column } => json!({ "left": brain.left(&column)? }),
        Request::Embedded { column, made } => json!({ "taken": brain.embedded(&column, &made)? }),
        Request::Changed { after, most } => gbrain_query::back::changed(brain, after, most)?,
        Request::Finish => json!({ "finished": brain.finish()? }),
        Request::Status => json!({ "status": brain.status()? }),
        Request::Version => json!({ "engine": engine() }),
        Request::Stop => json!({ "stopping": true }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn the_socket_is_at_no_moment_open_to_others() {
        let dir = std::env::temp_dir().join(format!("gbrain-socket-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (done, seen) = (AtomicBool::new(false), AtomicUsize::new(0));
        std::thread::scope(|threads| {
            threads.spawn(|| {
                while !done.load(SeqCst) {
                    for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                        let Ok(found) = std::fs::symlink_metadata(entry.path()) else { continue };
                        seen.fetch_add(1, SeqCst);
                        if found.permissions().mode() & 0o077 != 0 {
                            done.store(true, SeqCst);
                            panic!("{:?} has mode {:o}", entry.file_name(), found.permissions().mode());
                        }
                    }
                }
            });
            for _ in 0..3000 {
                if !done.load(SeqCst) {
                    drop(listen(&dir).unwrap());
                }
            }
            done.store(true, SeqCst);
        });
        assert!(seen.load(SeqCst) > 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
