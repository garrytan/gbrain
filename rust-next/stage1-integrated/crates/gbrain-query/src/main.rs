//! Serves one brain to the gbrain command on the same machine.
//!
//! `serve <dir>` answers on `<dir>/engine.sock`, which only the owner of the folder can open. Every line in is one request, every line out
//! its answer. The caller is what the gbrain command has verified: whoever can open the socket can read the files too.

#![forbid(unsafe_code)]

use gbrain_query::Ask;
use gbrain_query::brain::{Brain, Embeddings};
use gbrain_records::access::Caller;
use gbrain_records::rows::Change;
use gbrain_records::store::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{File, Permissions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

const USAGE: &str = "gbrain-engine create <dir> --columns <json>       a new brain; {\"name\": dimensions} of its embeddings
gbrain-engine serve <dir> [--idle-seconds <n>]
gbrain-engine load <dir> --changes <file> --vectors <file>       also while the brain is served
gbrain-engine stop <dir>       returns once it has stopped
gbrain-engine version";
const LINE_MOST: u64 = 64 << 20;
const SOCKET: &str = "engine.sock";
/// The exit code when another engine has the brain: worth another try.
const BRAIN_IN_USE: i32 = 75;
const PROTOCOL: u32 = 1;

/// Who asks. Without one, or with an empty one, it is nobody.
#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Who {
    local: bool,
    member: Option<String>,
}

impl From<Who> for Caller {
    fn from(w: Who) -> Self {
        Self {
            local: w.local && w.member.is_none(),
            member: w.member,
            ..Self::default()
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
    Stop,
}

/// One line of a file to load: a change, and for a page the SHA-256 of what was embedded for each of its chunks. Or a page to purge.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, untagged)]
enum Line {
    Change {
        change: Box<Change>,
        #[serde(default)]
        embedded: Vec<Option<String>>,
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

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&args) {
        let said = failure(&e);
        eprintln!("{said}");
        std::process::exit(if said["error"]["code"] == "brain_in_use" {
            BRAIN_IN_USE
        } else {
            1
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
            Brain::create(Path::new(dir), &serde_json::from_str(need("--columns")?)?)?;
            println!("{}", json!({ "created": dir }));
        }
        (Some("serve"), Some(dir)) => {
            let idle = named("--idle-seconds")
                .map(|s| {
                    s.parse()
                        .map_err(|_| Error::Refused("usage: --idle-seconds takes a number".into()))
                })
                .transpose()?;
            serve(Path::new(dir), idle.unwrap_or(0))?;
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
            let done = if let Ok(running) = UnixStream::connect(dir.join(SOCKET)) {
                load(changes, vectors, |request| send(&running, request))?
            } else {
                let brain = Brain::open(dir)?;
                let done = load(changes, vectors, |request| {
                    act(&brain, serde_json::from_value(request.clone())?)
                })?;
                brain.flush()?;
                done
            };
            println!("{done}");
        }
        _ => return Err(Error::Refused(format!("usage:\n{USAGE}"))),
    }
    Ok(())
}

/// Which program this is. It goes out with every answer.
fn engine() -> Value {
    json!({ "name": "gbrain-engine", "version": env!("CARGO_PKG_VERSION"), "commit": env!("GBRAIN_ENGINE_COMMIT"), "protocol": PROTOCOL })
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

/// Asks the engine that has the brain open.
fn send(mut running: &UnixStream, request: &Value) -> Result<Value> {
    running.write_all(format!("{request}\n").as_bytes())?;
    let mut reply = String::new();
    BufReader::new(running).read_line(&mut reply)?;
    let reply: Value = serde_json::from_str(&reply)?;
    match &reply["error"] {
        Value::Null => Ok(reply),
        e => Err(Error::Refused(
            e["message"].as_str().unwrap_or_default().into(),
        )),
    }
}

/// Loads the lines as they are: the same chunks, the same embeddings. A line that can't be saved, or whose embedding isn't in the file, stops
/// the load, and what was saved before it stays.
fn load(changes: &str, vectors: &str, ask: impl Fn(&Value) -> Result<Value>) -> Result<Value> {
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
    for (at, line) in BufReader::new(File::open(changes)?).lines().enumerate() {
        let bad = |why: String| Error::Refused(format!("bad_line: line {}: {why}", at + 1));
        let request = match serde_json::from_str(&line?).map_err(|e| bad(e.to_string()))? {
            Line::Purge { purge } => {
                json!({ "op": "purge", "source": purge.source, "slug": purge.slug })
            }
            Line::Change {
                change,
                embedded: hashes,
            } => {
                let chunks = if let Change::PutPage { chunks, .. } = &*change {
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
        ask(&request).map_err(|e| bad(failure(&e)["error"]["message"].to_string()))?;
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

fn serve(dir: &Path, idle: u64) -> Result<()> {
    // The store locks its file, so past this line no other engine has this brain, and a socket still there is a dead one's.
    let brain = Brain::open(dir)?;
    let socket = dir.join(SOCKET);
    let _ = std::fs::remove_file(&socket);
    // Nobody can connect between the two steps: a socket under another name is moved here once only its owner can open it.
    let private = dir.join("engine.new");
    let _ = std::fs::remove_file(&private);
    let listener = UnixListener::bind(&private)?;
    std::fs::set_permissions(&private, Permissions::from_mode(0o600))?;
    std::fs::rename(&private, &socket)?;
    let socket = Socket {
        file: std::fs::symlink_metadata(&socket)?.ino(),
        path: socket,
    };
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
        threads.spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(500));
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
                let _ = answer(brain, connection, socket);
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
    std::process::exit(i32::from(done.is_err()));
}

fn answer(brain: &Brain, connection: UnixStream, socket: &Socket) -> std::io::Result<()> {
    let mut out = connection.try_clone()?;
    let mut lines = BufReader::new(connection);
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
        let reply = request
            .and_then(|r| act(brain, r))
            .unwrap_or_else(|e| failure(&e));
        let mut reply = serde_json::to_vec(&reply)?;
        reply.push(b'\n');
        out.write_all(&reply)?;
        if stopping {
            stop(brain, socket);
        }
    }
}

fn act(brain: &Brain, request: Request) -> Result<Value> {
    Ok(match request {
        Request::Query { caller, ask } => {
            let caller = caller.into();
            let answer = brain.search().query(&caller, &ask)?;
            let known = brain.engine.store.newest().access.rights(&caller).is_some();
            json!({ "engine": engine(), "caller_known": known, "took_us": answer.took, "answer": answer })
        }
        Request::Save { change, embeddings } => {
            json!({ "saved": brain.save(&change, &embeddings)? })
        }
        Request::Purge { source, slug } => {
            let page = brain
                .engine
                .store
                .snapshot()?
                .unchecked()
                .page_at(&source, &slug)?;
            let page = page.ok_or_else(|| Error::Refused(format!("no_page: {source}/{slug}")))?;
            json!({ "purged": brain.save(&Change::PurgePage { page }, &Embeddings::new())? })
        }
        Request::Status => json!({ "status": brain.status()? }),
        Request::Stop => json!({ "stopping": true }),
    })
}
