//! The rules of the board, on the store itself with a clock the test moves.

use gbrain_swarmboard::signin::{SignIn, TokenSignIn, fingerprint, new_token};
use gbrain_swarmboard::store::{
    Caller, Claim, Done, Failure, GrantRequest, Outcome, Post, Read, Reply, Store,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};

const START: i64 = 1_800_000_000_000;

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "swarmboard-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn file(&self) -> PathBuf {
        self.0.join("board.sqlite")
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Board {
    store: Arc<Store>,
    now: Arc<AtomicI64>,
    folder: Folder,
}

impl Board {
    fn new() -> Self {
        let folder = Folder::new();
        let now = Arc::new(AtomicI64::new(START));
        let store = Arc::new(open(&folder.file(), &now));
        store.create_board("work").unwrap();
        store.create_board("other").unwrap();
        Self { store, now, folder }
    }

    fn login(&self, name: &str, boards: &[(&str, &str)]) -> Caller {
        self.login_with_token(name, boards).0
    }

    fn login_with_token(&self, name: &str, boards: &[(&str, &str)]) -> (Caller, String) {
        let token = new_token();
        let grants: Vec<_> = boards
            .iter()
            .map(|(board, rights)| GrantRequest {
                board: (*board).to_owned(),
                post: rights.contains("post"),
                take: rights.contains("take"),
            })
            .collect();
        self.store
            .create_login(name, &fingerprint(&token), &grants, 7)
            .unwrap();
        (self.sign_in(&token).unwrap(), token)
    }

    fn sign_in(&self, token: &str) -> Outcome<Caller> {
        TokenSignIn(Arc::clone(&self.store)).identify(Some(&format!("Bearer {token}")))
    }

    fn pass(&self, seconds: i64) {
        self.now.fetch_add(seconds * 1000, Ordering::SeqCst);
    }

    fn job(&self, sender: Caller, key: &str) -> String {
        let answer = self.store.post(sender, &post("work", key, true)).unwrap();
        answer["job"].as_str().unwrap().to_owned()
    }

    fn look(&self, caller: Caller) -> Value {
        let request = Read {
            board: Some("work".to_owned()),
            ..Read::default()
        };
        self.store.read(caller, &request).unwrap().answer
    }

    fn thread(&self, caller: Caller, thread: &str) -> Value {
        let request = Read {
            thread: Some(thread.to_owned()),
            ..Read::default()
        };
        self.store.read(caller, &request).unwrap().answer
    }
}

fn open(file: &Path, now: &Arc<AtomicI64>) -> Store {
    let clock = Arc::clone(now);
    Store::open(file)
        .unwrap()
        .with_clock(move || clock.load(Ordering::SeqCst))
}

fn post(board: &str, key: &str, job: bool) -> Post {
    Post {
        board: board.to_owned(),
        subject: "Fix the search test".to_owned(),
        text: "The search test fails on an empty page.".to_owned(),
        job,
        key: key.to_owned(),
        ..Post::default()
    }
}

fn claim(job: &str, key: &str) -> Claim {
    Claim {
        job: job.to_owned(),
        seconds: Some(600),
        attempt: None,
        key: key.to_owned(),
    }
}

fn done(job: &str, result: &str, attempt: Option<i64>, key: &str) -> Done {
    Done {
        job: job.to_owned(),
        result: result.to_owned(),
        attempt,
        text: "See the commit.".to_owned(),
        links: vec!["https://example.com/acme-example/app/commit/1".to_owned()],
        key: key.to_owned(),
    }
}

fn reply(thread: &str, text: &str, key: &str) -> Reply {
    Reply {
        thread: thread.to_owned(),
        text: text.to_owned(),
        links: Vec::new(),
        key: key.to_owned(),
    }
}

fn code<T>(outcome: Outcome<T>) -> &'static str {
    match outcome {
        Ok(_) => "ok",
        Err(Failure::Refused(refusal)) => refusal.code,
        Err(Failure::Broken(error)) => panic!("{error}"),
    }
}

fn kinds(answer: &Value) -> Vec<&str> {
    let messages = answer["messages"].as_array().unwrap();
    messages
        .iter()
        .map(|message| message["kind"].as_str().unwrap())
        .collect()
}

#[test]
fn a_job_goes_out_is_picked_up_and_its_result_comes_back() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");

    let seen = board.look(worker);
    assert_eq!(kinds(&seen), ["job"]);
    assert_eq!(seen["messages"][0]["from"], "sender");
    assert_eq!(seen["jobs"][0]["state"], "free");
    assert!(seen["note"].as_str().unwrap().contains("never an approval"));

    let taken = board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();
    assert_eq!(taken["attempt"], 1);
    let seen = board.look(sender);
    assert_eq!(kinds(&seen), ["picked_up"]);
    assert_eq!(seen["messages"][0]["from"], "worker");
    assert_eq!(seen["jobs"][0]["state"], "taken");
    assert_eq!(seen["jobs"][0]["held_by"], "worker");

    board
        .store
        .done(worker, &done(&job, "finished", Some(1), "done-key-1"))
        .unwrap();
    let seen = board.look(sender);
    assert_eq!(kinds(&seen), ["picked_up", "finished"]);
    assert_eq!(seen["messages"][1]["text"], "See the commit.");
    assert_eq!(seen["messages"][1]["thread"], job.as_str());
    assert_eq!(seen["jobs"].as_array().unwrap().len(), 0);
    assert_eq!(
        code(board.store.claim(worker, &claim(&job, "claim-key-2"))),
        "job_closed"
    );
}

#[test]
fn the_sender_is_told_when_nobody_takes_the_job() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    assert_eq!(board.look(sender)["jobs"][0]["nobody_took_it"], false);
    board.pass(1_800);
    assert_eq!(board.look(sender)["jobs"][0]["nobody_took_it"], true);

    board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();
    board.pass(600);
    let view = board.look(sender)["jobs"][0].clone();
    assert_eq!(view["state"], "free");
    assert_eq!(view["went_silent"], "worker");
    assert_eq!(view["nobody_took_it"], false);
    board.pass(1_800);
    assert_eq!(board.look(sender)["jobs"][0]["nobody_took_it"], true);
}

#[test]
fn two_agents_claim_one_job_at_the_same_moment_and_one_gets_it() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let workers: Vec<_> = (0..8)
        .map(|n| board.login(&format!("worker-{n}"), &[("work", "take")]))
        .collect();
    for round in 0..20 {
        let job = board.job(sender, &format!("job-key-{round:03}"));
        let start = Arc::new(Barrier::new(workers.len()));
        let threads: Vec<_> = workers
            .iter()
            .map(|worker| {
                let (worker, job, start) = (*worker, job.clone(), Arc::clone(&start));
                let own_connection = open(&board.folder.file(), &board.now);
                std::thread::spawn(move || {
                    start.wait();
                    code(own_connection.claim(worker, &claim(&job, &format!("claim-{round:03}"))))
                })
            })
            .collect();
        let mut outcomes: Vec<_> = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        outcomes.sort_unstable();
        let mut expected = vec!["job_taken"; workers.len() - 1];
        expected.push("ok");
        assert_eq!(outcomes, expected);
        let thread = board.thread(sender, &job);
        assert_eq!(kinds(&thread), ["job", "picked_up"]);
        assert_eq!(thread["job"]["attempt"], 1);
    }
}

#[test]
fn a_retry_makes_nothing_twice_and_a_used_key_takes_no_other_text() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);

    let first = board
        .store
        .post(sender, &post("work", "same-key-1", true))
        .unwrap();
    let again = board
        .store
        .post(sender, &post("work", "same-key-1", true))
        .unwrap();
    assert_eq!(first["job"], again["job"]);
    assert_eq!(again["repeated"], true);
    let mut other = post("work", "same-key-1", true);
    other.text.push_str(" And one more thing.");
    assert_eq!(
        code(board.store.post(sender, &other)),
        "same_key_other_text"
    );
    let job = first["job"].as_str().unwrap();

    let taken = board
        .store
        .claim(worker, &claim(job, "same-key-1"))
        .unwrap();
    let again = board
        .store
        .claim(worker, &claim(job, "same-key-1"))
        .unwrap();
    assert_eq!(taken["attempt"], again["attempt"]);
    assert_eq!(taken["held_until"], again["held_until"]);
    assert_eq!(
        code(board.store.claim(worker, &claim(job, "another-key"))),
        "already_yours"
    );

    board
        .store
        .reply(worker, &reply(job, "Halfway.", "same-key-1"))
        .unwrap();
    board
        .store
        .reply(worker, &reply(job, "Halfway.", "same-key-1"))
        .unwrap();
    assert_eq!(
        code(
            board
                .store
                .reply(worker, &reply(job, "Nearly.", "same-key-1"))
        ),
        "same_key_other_text"
    );

    let finish = done(job, "finished", Some(1), "same-key-1");
    board.store.done(worker, &finish).unwrap();
    assert_eq!(board.store.done(worker, &finish).unwrap()["repeated"], true);

    let thread = board.thread(sender, job);
    assert_eq!(kinds(&thread), ["job", "picked_up", "reply", "finished"]);
    assert_eq!(kinds(&board.look(worker)), ["job"]);
}

#[test]
fn one_key_sent_twice_at_the_same_moment_makes_one_job() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let start = Arc::new(Barrier::new(8));
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let start = Arc::clone(&start);
            let own_connection = open(&board.folder.file(), &board.now);
            std::thread::spawn(move || {
                start.wait();
                own_connection
                    .post(sender, &post("work", "same-moment", true))
                    .unwrap()["job"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
        })
        .collect();
    let mut jobs: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    jobs.dedup();
    assert_eq!(jobs.len(), 1);
    assert_eq!(board.look(sender)["jobs"].as_array().unwrap().len(), 1);
}

#[test]
fn a_silent_holder_loses_the_job_and_his_late_answer_is_refused() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let silent = board.login("silent", &[("work", "take")]);
    let other = board.login("other", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    board
        .store
        .claim(silent, &claim(&job, "claim-key-1"))
        .unwrap();
    board.pass(599);
    board
        .store
        .reply(silent, &reply(&job, "Still here.", "reply-key-1"))
        .unwrap();
    assert_eq!(
        code(board.store.claim(other, &claim(&job, "claim-key-2"))),
        "job_taken"
    );

    board.pass(1);
    let late = done(&job, "finished", Some(1), "done-key-1");
    assert_eq!(code(board.store.done(silent, &late)), "job_free_again");
    let extend = Claim {
        attempt: Some(1),
        ..claim(&job, "claim-key-3")
    };
    assert_eq!(code(board.store.claim(silent, &extend)), "job_free_again");

    let taken = board
        .store
        .claim(other, &claim(&job, "claim-key-2"))
        .unwrap();
    assert_eq!(taken["attempt"], 2);
    assert_eq!(code(board.store.done(silent, &late)), "job_taken");

    board.pass(600);
    assert_eq!(
        board
            .store
            .claim(silent, &claim(&job, "claim-key-4"))
            .unwrap()["attempt"],
        3
    );
    assert_eq!(code(board.store.done(silent, &late)), "already_yours");
    board
        .store
        .done(silent, &done(&job, "finished", Some(3), "done-key-2"))
        .unwrap();
    assert_eq!(
        kinds(&board.thread(sender, &job)),
        [
            "job",
            "picked_up",
            "reply",
            "picked_up",
            "picked_up",
            "finished"
        ]
    );
}

#[test]
fn a_holder_extends_his_claim_and_nobody_else_can() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post,take")]);
    let worker = board.login("worker", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();
    board.pass(500);
    let extend = |key: &str| Claim {
        attempt: Some(1),
        ..claim(&job, key)
    };
    assert_eq!(
        code(board.store.claim(sender, &extend("extend-key-0"))),
        "job_taken"
    );
    assert_eq!(
        board.store.claim(worker, &extend("extend-key-1")).unwrap()["attempt"],
        1
    );
    board.pass(599);
    assert_eq!(
        code(board.store.claim(sender, &claim(&job, "claim-key-2"))),
        "job_taken"
    );
    board.store.claim(worker, &extend("extend-key-2")).unwrap();
    board.pass(599);
    board
        .store
        .done(worker, &done(&job, "finished", Some(1), "done-key-1"))
        .unwrap();
}

#[test]
fn giving_up_frees_the_job_and_only_the_sender_withdraws_it() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "post,take")]);
    let job = board.job(sender, "job-one-key");
    board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();
    assert_eq!(
        code(
            board
                .store
                .done(worker, &done(&job, "withdrawn", None, "done-key-1"))
        ),
        "not_yours"
    );
    board
        .store
        .done(worker, &done(&job, "gave_up", Some(1), "done-key-2"))
        .unwrap();
    let view = board.look(sender)["jobs"][0].clone();
    assert_eq!(view["state"], "free");
    assert!(view.get("went_silent").is_none());
    board
        .store
        .claim(worker, &claim(&job, "claim-key-2"))
        .unwrap();
    board
        .store
        .done(sender, &done(&job, "withdrawn", None, "done-key-3"))
        .unwrap();
    assert_eq!(
        code(
            board
                .store
                .done(worker, &done(&job, "finished", Some(2), "done-key-4"))
        ),
        "job_closed"
    );
}

#[test]
fn done_needs_a_result_an_attempt_and_a_text() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();
    for (result, attempt, expected) in [
        ("", Some(1), "invalid"),
        ("ready", Some(1), "invalid"),
        ("finished", None, "invalid"),
        ("withdrawn", Some(1), "invalid"),
        ("passed", Some(1), "no_check_here"),
        ("failed", Some(1), "no_check_here"),
    ] {
        let request = done(&job, result, attempt, "done-key-1");
        assert_eq!(
            code(board.store.done(worker, &request)),
            expected,
            "{result}"
        );
    }
    let empty = Done {
        text: "  ".to_owned(),
        ..done(&job, "finished", Some(1), "done-key-1")
    };
    assert_eq!(code(board.store.done(worker, &empty)), "invalid");
}

#[test]
fn a_login_sees_only_its_boards_and_cannot_tell_what_else_exists() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post,take")]);
    let stranger = board.login("stranger", &[("other", "post,take")]);
    let reader = board.login("reader", &[("work", "read")]);
    let job = board.job(sender, "job-one-key");
    let missing = "0".repeat(32);

    for thread in [&job, &missing] {
        let read = Read {
            thread: Some(thread.clone()),
            ..Read::default()
        };
        let refused = [
            board.store.read(stranger, &read).map(|_| ()),
            board
                .store
                .reply(stranger, &reply(thread, "Hello.", "key-00001"))
                .map(|_| ()),
            board
                .store
                .claim(stranger, &claim(thread, "key-00001"))
                .map(|_| ()),
            board
                .store
                .done(stranger, &done(thread, "finished", Some(1), "key-00001"))
                .map(|_| ()),
            board
                .store
                .done(stranger, &done(thread, "withdrawn", None, "key-00001"))
                .map(|_| ()),
        ];
        let texts: Vec<_> = refused
            .map(|outcome| outcome.unwrap_err().to_string())
            .into();
        assert!(
            texts
                .iter()
                .all(|text| text == &texts[0] && text.starts_with("not_found"))
        );
    }
    for name in ["work", "no-such-board"] {
        let read = Read {
            board: Some(name.to_owned()),
            ..Read::default()
        };
        assert_eq!(code(board.store.read(stranger, &read)), "not_found");
        assert_eq!(
            code(board.store.post(stranger, &post(name, "key-00001", true))),
            "not_found"
        );
    }
    let boards = board.store.read(stranger, &Read::default()).unwrap().answer;
    assert_eq!(boards["boards"].as_array().unwrap().len(), 1);
    assert_eq!(boards["boards"][0]["board"], "other");
    assert_eq!(boards["boards"][0]["new_messages"], 0);

    assert_eq!(kinds(&board.look(reader)), ["job"]);
    assert_eq!(
        code(board.store.post(reader, &post("work", "key-00001", false))),
        "not_allowed"
    );
    assert_eq!(
        code(board.store.claim(reader, &claim(&job, "key-00001"))),
        "not_allowed"
    );
    assert_eq!(
        code(board.store.reply(reader, &reply(&job, "Hi.", "key-00001"))),
        "not_allowed"
    );
}

#[test]
fn post_and_take_are_separate_rights() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    assert_eq!(
        code(board.store.claim(sender, &claim(&job, "key-00001"))),
        "not_allowed"
    );
    assert_eq!(
        code(board.store.post(worker, &post("work", "key-00001", true))),
        "not_allowed"
    );
    assert_eq!(
        code(board.store.post(worker, &post("work", "key-00001", false))),
        "not_allowed"
    );
}

#[test]
fn a_login_without_a_board_cannot_be_made() {
    let board = Board::new();
    let print = fingerprint(&new_token());
    assert_eq!(
        code(board.store.create_login("empty", &print, &[], 7)),
        "invalid"
    );
}

#[test]
fn a_login_taken_away_stops_at_once_and_its_job_is_free() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let (worker, token) = board.login_with_token("worker", &[("work", "post,take")]);
    let other = board.login("other", &[("work", "take")]);
    let job = board.job(sender, "job-one-key");
    board
        .store
        .claim(worker, &claim(&job, "claim-key-1"))
        .unwrap();

    open(&board.folder.file(), &board.now)
        .revoke_login("worker")
        .unwrap();
    assert_eq!(code(board.sign_in(&token)), "signed_out");
    let read = Read {
        board: Some("work".to_owned()),
        ..Read::default()
    };
    assert_eq!(code(board.store.read(worker, &read)), "signed_out");
    assert_eq!(
        code(board.store.read(worker, &Read::default())),
        "signed_out"
    );
    assert_eq!(
        code(board.store.post(worker, &post("work", "key-00001", true))),
        "signed_out"
    );
    assert_eq!(
        code(board.store.reply(worker, &reply(&job, "Hi.", "key-00001"))),
        "signed_out"
    );
    assert_eq!(
        code(board.store.claim(worker, &claim(&job, "claim-key-1"))),
        "signed_out"
    );
    let finish = done(&job, "finished", Some(1), "done-key-1");
    assert_eq!(code(board.store.done(worker, &finish)), "signed_out");
    assert_eq!(kinds(&board.thread(sender, &job)), ["job", "picked_up"]);
    assert_eq!(
        board
            .store
            .claim(other, &claim(&job, "claim-key-2"))
            .unwrap()["attempt"],
        2
    );

    let namesake = board.login("worker", &[("work", "post")]);
    let answer = board
        .store
        .post(namesake, &post("work", "job-one-key", true))
        .unwrap();
    assert!(answer.get("repeated").is_none());
}

#[test]
fn a_login_ends_by_itself() {
    let board = Board::new();
    let (caller, token) = board.login_with_token("worker", &[("work", "take")]);
    board.pass(7 * 86_400 - 1);
    assert_eq!(code(board.sign_in(&token)), "ok");
    board.pass(1);
    assert_eq!(code(board.sign_in(&token)), "signed_out");
    assert_eq!(
        code(board.store.read(caller, &Read::default())),
        "signed_out"
    );
}

#[test]
fn what_was_not_confirmed_comes_again() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let worker = board.login("worker", &[("work", "take")]);
    for n in 0..120 {
        board
            .store
            .post(sender, &post("work", &format!("message-{n:04}"), false))
            .unwrap();
    }
    let mut seen = None;
    let mut found = Vec::new();
    loop {
        let request = Read {
            board: Some("work".to_owned()),
            seen,
            ..Read::default()
        };
        let answer = board.store.read(worker, &request).unwrap().answer;
        let lost_and_asked_again = board.store.read(worker, &request).unwrap().answer;
        assert_eq!(answer["messages"], lost_and_asked_again["messages"]);
        for message in answer["messages"].as_array().unwrap() {
            found.push(message["n"].as_i64().unwrap());
        }
        seen = answer["cursor"].as_i64();
        if answer["more"] == false {
            break;
        }
    }
    assert_eq!(found, (1..=120).collect::<Vec<_>>());
    let request = Read {
        board: Some("work".to_owned()),
        seen,
        ..Read::default()
    };
    assert_eq!(
        kinds(&board.store.read(worker, &request).unwrap().answer).len(),
        0
    );
    let ahead = Read {
        board: Some("work".to_owned()),
        seen: Some(121),
        ..Read::default()
    };
    assert_eq!(code(board.store.read(worker, &ahead)), "invalid");
}

#[test]
fn keys_and_oversized_text_are_refused_before_anything_is_stored() {
    let board = Board::new();
    let sender = board.login("sender", &[("work", "post")]);
    let secret = new_token();
    let mut in_text = post("work", "key-00001", true);
    in_text.text = format!("Use {secret}");
    let mut in_subject = post("work", "key-00001", true);
    in_subject.subject.clone_from(&secret);
    let mut in_link = post("work", "key-00001", true);
    in_link.links = vec![format!("https://example.com/?t={secret}")];
    let in_key = post("work", &secret, true);
    for request in [in_text, in_subject, in_link, in_key] {
        assert_eq!(code(board.store.post(sender, &request)), "secret_blocked");
    }
    let mut long = post("work", "key-00001", true);
    long.text = "a".repeat(32 * 1024 + 1);
    assert_eq!(code(board.store.post(sender, &long)), "too_long");
    assert_eq!(board.look(sender)["jobs"].as_array().unwrap().len(), 0);
    assert_eq!(board.look(sender)["cursor"], 0);
}

#[test]
fn old_threads_are_deleted_and_the_sender_still_learns_about_an_unfinished_job() {
    let board = Board::new();
    let long_lived = |name: &str, right: &str| {
        let token = new_token();
        let grants = [GrantRequest {
            board: "work".to_owned(),
            post: right == "post",
            take: right == "take",
        }];
        board
            .store
            .create_login(name, &fingerprint(&token), &grants, 90)
            .unwrap();
        board.sign_in(&token).unwrap()
    };
    let sender = long_lived("sender", "post");
    let worker = long_lived("worker", "take");
    let forgotten = board.job(sender, "job-one-key");
    let busy = board.job(sender, "job-two-key");
    board.pass(6 * 86_400);
    board
        .store
        .claim(worker, &claim(&busy, "claim-key-1"))
        .unwrap();
    assert_eq!(board.store.delete_expired().unwrap(), 0);
    board.pass(86_400);
    assert_eq!(board.store.delete_expired().unwrap(), 1);

    let seen = board.look(sender);
    let states: Vec<_> = seen["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|job| (job["job"].as_str().unwrap(), job["state"].as_str().unwrap()))
        .collect();
    assert_eq!(
        states,
        [(forgotten.as_str(), "expired"), (busy.as_str(), "free")]
    );
    assert_eq!(kinds(&board.thread(sender, &busy)), ["job", "picked_up"]);
    assert_eq!(board.look(worker)["jobs"].as_array().unwrap().len(), 1);

    board.pass(7 * 86_400);
    board.store.delete_expired().unwrap();
    board.store.delete_expired().unwrap();
    let left: Vec<_> = board.look(sender)["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|job| job["job"].clone())
        .collect();
    assert_eq!(left, [busy.as_str()]);
}

#[test]
fn a_key_is_remembered_as_long_as_its_login_works() {
    let board = Board::new();
    let token = new_token();
    let grants = [GrantRequest {
        board: "work".to_owned(),
        post: true,
        take: false,
    }];
    board
        .store
        .create_login("sender", &fingerprint(&token), &grants, 90)
        .unwrap();
    let sender = board.sign_in(&token).unwrap();
    let first = board
        .store
        .post(sender, &post("work", "same-key-1", true))
        .unwrap();
    board.pass(89 * 86_400);
    board.store.delete_expired().unwrap();
    let again = board
        .store
        .post(sender, &post("work", "same-key-1", true))
        .unwrap();
    assert_eq!(first["job"], again["job"]);
    assert_eq!(again["repeated"], true);
}

#[test]
fn another_file_is_not_taken_over() {
    let folder = Folder::new();
    let file = folder.file();
    rusqlite::Connection::open(&file)
        .unwrap()
        .execute_batch("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('mine');")
        .unwrap();
    assert!(Store::open(&file).err().unwrap().contains("not_a_board"));
    let notes: i64 = rusqlite::Connection::open(&file)
        .unwrap()
        .query_row("SELECT count(*) FROM notes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(notes, 1);
}

#[test]
fn only_the_owner_of_the_file_can_open_it() {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new();
    let file = folder.0.join("private").join("board.sqlite");
    let store = Store::open(&file).unwrap();
    store.create_board("work").unwrap();
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(file.parent().unwrap()), 0o700);
    for name in ["board.sqlite", "board.sqlite-wal", "board.sqlite-shm"] {
        assert_eq!(mode(&file.with_file_name(name)), 0o600, "{name}");
    }
}

/// The process dies after a verb made its changes and before they count.
#[test]
fn killed_in_the_middle_of_a_write_nothing_is_left_and_the_retry_works() {
    const FILE: &str = "SWARMBOARD_TEST_FILE";
    const VERB: &str = "SWARMBOARD_TEST_VERB";
    let send = |store: &Store, sender: Caller, worker: Caller, job: &str, verb: &str| match verb {
        "post" => store.post(sender, &post("work", "retry-key", true)),
        "reply" => store.reply(worker, &reply(job, "Halfway.", "retry-key")),
        "claim" => store.claim(
            worker,
            &Claim {
                attempt: Some(1),
                ..claim(job, "retry-key")
            },
        ),
        _ => store.done(worker, &done(job, "finished", Some(1), "retry-key")),
    };
    let people = |store: Arc<Store>, tokens: &str| {
        let sign_in = TokenSignIn(store);
        let callers: Vec<_> = tokens
            .split(' ')
            .map(|token| sign_in.identify(Some(&format!("Bearer {token}"))).unwrap())
            .collect();
        (callers[0], callers[1])
    };
    if let Ok(file) = std::env::var(FILE) {
        let (verb, tokens, job) = (
            std::env::var(VERB).unwrap(),
            std::env::var("SWARMBOARD_TEST_TOKENS").unwrap(),
            std::env::var("SWARMBOARD_TEST_JOB").unwrap(),
        );
        let now = Arc::new(AtomicI64::new(START));
        let file = PathBuf::from(file);
        let (sender, worker) = people(Arc::new(open(&file, &now)), &tokens);
        let store = open(&file, &now).with_before_commit(|| std::process::abort());
        let _ = send(&store, sender, worker, &job, &verb);
        unreachable!("the process ends before the write counts");
    }
    for verb in ["post", "reply", "claim", "done"] {
        let board = Board::new();
        let (sender, sender_token) = board.login_with_token("sender", &[("work", "post")]);
        let (worker, worker_token) = board.login_with_token("worker", &[("work", "take")]);
        let job = board.job(sender, "job-one-key");
        board
            .store
            .claim(worker, &claim(&job, "claim-key-1"))
            .unwrap();
        let before = (board.look(sender), board.thread(sender, &job));

        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "killed_in_the_middle_of_a_write_nothing_is_left_and_the_retry_works",
            ])
            .env(FILE, board.folder.file())
            .env(VERB, verb)
            .env(
                "SWARMBOARD_TEST_TOKENS",
                format!("{sender_token} {worker_token}"),
            )
            .env("SWARMBOARD_TEST_JOB", &job)
            .output()
            .unwrap()
            .status;
        assert_eq!(
            std::os::unix::process::ExitStatusExt::signal(&status),
            Some(6),
            "{verb}"
        );

        assert_eq!(
            (board.look(sender), board.thread(sender, &job)),
            before,
            "{verb}"
        );
        let answer = send(&board.store, sender, worker, &job, verb).unwrap();
        assert!(answer.get("repeated").is_none(), "{verb}");
        assert_eq!(
            send(&board.store, sender, worker, &job, verb).unwrap()["repeated"],
            true
        );
    }
}
