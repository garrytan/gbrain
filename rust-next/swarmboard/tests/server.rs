//! The real program over HTTP: logins, waiting, doors, and `kill -9`.

use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PROGRAM: &str = env!("CARGO_BIN_EXE_gbrain-swarmboard");

struct Host {
    folder: PathBuf,
    port: u16,
    child: Option<Child>,
}

impl Host {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let folder = std::env::temp_dir().join(format!(
            "swarmboard-server-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let mut host = Self {
            folder,
            port: 0,
            child: None,
        };
        host.command(&["board", "work"]);
        host.start();
        host
    }

    fn database(&self) -> String {
        self.folder.join("board.sqlite").display().to_string()
    }

    fn command(&self, arguments: &[&str]) -> String {
        let output = Command::new(PROGRAM)
            .args(arguments)
            .args(["--db", &self.database()])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn login(&self, name: &str, grant: &str) -> String {
        let file = self.folder.join(format!("{name}.token"));
        let output = Command::new(PROGRAM)
            .args(["token", "--out"])
            .arg(&file)
            .output()
            .unwrap();
        let fingerprint = String::from_utf8(output.stdout).unwrap();
        let token = std::fs::read_to_string(&file).unwrap();
        assert!(!fingerprint.contains(&token));
        let printed = self.command(&[
            "login",
            name,
            "--fingerprint",
            fingerprint.trim(),
            "--board",
            grant,
        ]);
        assert!(!printed.contains(&token));
        token
    }

    fn start(&mut self) {
        let mut child = Command::new(PROGRAM)
            .args([
                "serve",
                "--listen",
                &format!("127.0.0.1:{}", self.port),
                "--db",
                &self.database(),
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let address = line.trim().strip_suffix("/mcp").unwrap();
        self.port = address.rsplit(':').next().unwrap().parse().unwrap();
        self.child = Some(child);
    }

    fn kill(&mut self) {
        let mut child = self.child.take().unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
    }

    fn agent(&self, token: &str) -> Agent {
        Agent {
            port: self.port,
            token: token.to_owned(),
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if self.child.is_some() {
            self.kill();
        }
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

#[derive(Clone)]
struct Agent {
    port: u16,
    token: String,
}

impl Agent {
    fn send(&self, extra: &str, message: &Value) -> std::io::Result<(u16, Value)> {
        let body = message.to_string();
        let mut stream = TcpStream::connect(("127.0.0.1", self.port))?;
        stream.set_read_timeout(Some(Duration::from_secs(60)))?;
        let host = if extra.contains("Host:") {
            ""
        } else {
            "Host: 127.0.0.1\r\n"
        };
        write!(
            stream,
            "POST /mcp HTTP/1.1\r\n{host}Connection: close\r\nContent-Type: application/json\r\nAuthorization: Bearer {}\r\n{extra}Content-Length: {}\r\n\r\n{body}",
            self.token,
            body.len()
        )?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer)?;
        let broken = || std::io::Error::other("the answer was cut off");
        let (head, body) = answer.split_once("\r\n\r\n").ok_or_else(broken)?;
        let status = head
            .split(' ')
            .nth(1)
            .ok_or_else(broken)?
            .parse()
            .map_err(|_| broken())?;
        let body = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).map_err(|_| broken())?
        };
        Ok((status, body))
    }

    fn try_call(&self, verb: &str, arguments: &Value) -> std::io::Result<Value> {
        let message = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": verb, "arguments": arguments },
        });
        let (status, answer) = self.send("", &message)?;
        if status == 200 {
            Ok(answer["result"]["structuredContent"].clone())
        } else {
            Ok(answer)
        }
    }

    fn call(&self, verb: &str, arguments: &Value) -> Value {
        self.try_call(verb, arguments).unwrap()
    }

    /// Sends the same call until an answer arrives, as an agent should.
    fn insist(&self, verb: &str, arguments: &Value) -> Value {
        let give_up = Instant::now() + Duration::from_secs(30);
        loop {
            match self.try_call(verb, arguments) {
                Ok(answer) => return answer,
                Err(error) => assert!(Instant::now() < give_up, "{error}"),
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn job(key: &str) -> Value {
    json!({ "board": "work", "subject": "Fix the search test", "text": "It fails on an empty page.", "job": true, "key": key })
}

#[test]
fn an_mcp_client_finds_five_tools_and_hands_over_a_job() {
    let host = Host::new();
    let sender = host.agent(&host.login("sender", "work=post"));
    let worker = host.agent(&host.login("worker", "work=take"));
    let (_, hello) = sender
        .send("", &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } }))
        .unwrap();
    assert_eq!(hello["result"]["protocolVersion"], "2025-06-18");
    let (status, nothing) = sender
        .send(
            "",
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        )
        .unwrap();
    assert_eq!((status, nothing), (202, Value::Null));
    let (_, list) = sender
        .send(
            "",
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .unwrap();
    let names: Vec<_> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["post", "read", "reply", "claim", "done"]);
    let (_, unknown) = sender
        .send("", &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "delete" } }))
        .unwrap();
    assert_eq!(unknown["error"]["code"], -32602);

    let posted = sender.call("post", &job("job-one-key"));
    let taken = worker.call(
        "claim",
        &json!({ "job": posted["job"], "key": "claim-key-1" }),
    );
    let finished = worker.call(
        "done",
        &json!({ "job": posted["job"], "attempt": taken["attempt"], "result": "finished", "text": "Fixed.", "key": "done-key-1" }),
    );
    assert_eq!(finished["state"], "finished");
    let seen = sender.call("read", &json!({ "board": "work" }));
    assert_eq!(seen["messages"][1]["text"], "Fixed.");
    let typo = sender.call("read", &json!({ "bord": "work" }));
    assert_eq!(typo["code"], "invalid");
}

#[test]
fn nobody_gets_in_without_a_login_or_through_the_wrong_door() {
    let host = Host::new();
    let token = host.login("worker", "work=take");
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    let unknown = "gbrain_sb_".to_owned() + &"0".repeat(64);
    let answers: Vec<_> = ["", "nonsense", &unknown, &token[..token.len() - 1]]
        .iter()
        .map(|wrong| host.agent(wrong).send("", &list).unwrap())
        .collect();
    assert!(
        answers
            .iter()
            .all(|answer| answer.0 == 401 && *answer == answers[0])
    );

    let worker = host.agent(&token);
    assert_eq!(worker.send("", &list).unwrap().0, 200);
    for (extra, reason) in [
        ("Tailscale-Funnel-Request: ?1\r\n", "public_tunnel_refused"),
        ("Origin: https://example.com\r\n", "browser_refused"),
        ("Host: example.com\r\n", "unknown_host"),
    ] {
        assert_eq!(
            worker.send(extra, &list).unwrap(),
            (403, json!({ "code": reason }))
        );
    }
    let output = Command::new(PROGRAM)
        .args(["serve", "--listen", "0.0.0.0:0", "--db", &host.database()])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let (status, answer) = worker
        .send("MCP-Protocol-Version: 2026-07-28\r\n", &list)
        .unwrap();
    assert_eq!((status, &answer["error"]["code"]), (400, &json!(-32022)));
}

#[test]
fn a_waiting_reader_wakes_for_news_and_ends_when_its_login_is_taken_away() {
    let host = Host::new();
    let sender = host.agent(&host.login("sender", "work=post"));
    let worker = host.agent(&host.login("worker", "work=take"));
    let wait = json!({ "board": "work", "wait_seconds": 40 });
    let waiting = |agent: &Agent, arguments: Value| {
        let agent = agent.clone();
        let thread = std::thread::spawn(move || {
            let start = Instant::now();
            (agent.call("read", &arguments), start.elapsed())
        });
        std::thread::sleep(Duration::from_millis(700));
        thread
    };
    let reader = waiting(&worker, wait.clone());
    let posted = sender.call("post", &job("job-one-key"));
    let (news, took) = reader.join().unwrap();
    assert_eq!(news["messages"][0]["thread"], posted["job"]);
    assert!(took < Duration::from_secs(10));

    let reader = waiting(
        &worker,
        json!({ "board": "work", "seen": news["cursor"], "wait_seconds": 40 }),
    );
    host.command(&["revoke", "worker"]);
    let (ended, took) = reader.join().unwrap();
    assert_eq!(ended["code"], "signed_out");
    assert!(took < Duration::from_secs(10));
    assert_eq!(worker.call("read", &wait)["code"], "signed_out");
}

/// Senders and workers keep going while the program is killed again and again.
/// Afterwards every job was made once, held by one agent and finished once.
#[test]
fn killed_again_and_again_nothing_is_lost_or_doubled() {
    const SENDERS: usize = 3;
    const WORKERS: usize = 3;
    const JOBS: usize = 25;
    const MIN_KILLS: usize = 15;
    let mut host = Host::new();
    let senders: Vec<_> = (0..SENDERS)
        .map(|n| host.agent(&host.login(&format!("sender-{n}"), "work=post")))
        .collect();
    let workers: Vec<_> = (0..WORKERS)
        .map(|n| host.agent(&host.login(&format!("worker-{n}"), "work=take")))
        .collect();
    let all_posted = Arc::new(AtomicUsize::new(0));
    let kills = Arc::new(AtomicUsize::new(0));
    let promised: Arc<Mutex<BTreeMap<String, String>>> = Arc::default();
    let finished: Arc<Mutex<Vec<(String, i64)>>> = Arc::default();

    let started = Instant::now();
    let mut threads = Vec::new();
    for (n, sender) in senders.iter().cloned().enumerate() {
        let (promised, all_posted) = (Arc::clone(&promised), Arc::clone(&all_posted));
        threads.push(std::thread::spawn(move || {
            for number in 0..JOBS {
                let key = format!("job-{n}-{number:04}");
                let answer = sender.insist("post", &job(&key));
                let id = answer["job"].as_str().unwrap().to_owned();
                assert!(promised.lock().unwrap().insert(id, key).is_none());
            }
            all_posted.fetch_add(1, Ordering::SeqCst);
        }));
    }
    for (n, worker) in workers.iter().cloned().enumerate() {
        let (finished, all_posted, kills) = (
            Arc::clone(&finished),
            Arc::clone(&all_posted),
            Arc::clone(&kills),
        );
        threads.push(std::thread::spawn(move || {
            for round in 0.. {
                assert!(started.elapsed() < Duration::from_secs(90), "the work never ends");
                let last_look = all_posted.load(Ordering::SeqCst) == SENDERS;
                let seen = worker.insist("read", &json!({ "board": "work" }));
                let jobs = seen["jobs"].as_array().unwrap();
                let Some(free) = jobs.iter().find(|job| job["state"] == "free") else {
                    if last_look && jobs.is_empty() && kills.load(Ordering::SeqCst) >= MIN_KILLS {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let id = free["job"].as_str().unwrap().to_owned();
                let taken = worker.insist("claim", &json!({ "job": id, "key": format!("claim-{n}-{round:05}") }));
                let Some(attempt) = taken["attempt"].as_i64() else {
                    assert!(["job_taken", "job_closed"].contains(&taken["code"].as_str().unwrap()), "{taken}");
                    continue;
                };
                let done = worker.insist(
                    "done",
                    &json!({ "job": id, "attempt": attempt, "result": "finished", "text": "Fixed.", "key": format!("done-{n}-{round:05}") }),
                );
                assert_eq!(done["state"], "finished", "{done}");
                finished.lock().unwrap().push((id, attempt));
            }
        }));
    }

    let running = Arc::new(AtomicBool::new(true));
    let watcher = {
        let running = Arc::clone(&running);
        std::thread::spawn(move || {
            let outcomes: Vec<_> = threads
                .into_iter()
                .map(std::thread::JoinHandle::join)
                .collect();
            running.store(false, Ordering::SeqCst);
            for outcome in outcomes {
                outcome.unwrap();
            }
        })
    };
    let mut pause = 7;
    while running.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(20 + pause % 90));
        pause = pause * 31 + 11;
        pause %= 1009;
        if !running.load(Ordering::SeqCst) {
            break;
        }
        host.kill();
        kills.fetch_add(1, Ordering::SeqCst);
        host.start();
    }
    watcher.join().unwrap();

    let promised = promised.lock().unwrap();
    let mut finished = finished.lock().unwrap().clone();
    finished.sort();
    assert_eq!(promised.len(), SENDERS * JOBS);
    assert_eq!(
        finished,
        promised
            .keys()
            .map(|id| (id.clone(), 1))
            .collect::<Vec<_>>()
    );
    for id in promised.keys() {
        let thread = senders[0].call("read", &json!({ "thread": id }));
        let kinds: Vec<_> = thread["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["kind"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["job", "picked_up", "finished"]);
    }
    let file = rusqlite::Connection::open(host.database()).unwrap();
    let count = |sql: &str| file.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(
        count("SELECT count(*) FROM messages"),
        i64::try_from(3 * SENDERS * JOBS).unwrap()
    );
    assert_eq!(count("SELECT count(DISTINCT n) - max(n) FROM messages"), 0);
    let healthy: String = file
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(healthy, "ok");
}
