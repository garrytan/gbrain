//! The swap fence: refusal, persistence, the run's own calls, the optimistic race and an explicit
//! transaction opened before the install.

use super::*;
use crate::pages::{PageInput, PutPageOptions};
use crate::{OpenOptions, Store, error};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::channel;
use std::time::Duration;

fn dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-tmp")
        .join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn open(dir: &std::path::Path, concurrent: bool) -> Store {
    let options = OpenOptions {
        concurrent_writes: concurrent,
        ..OpenOptions::default()
    };
    Store::open_dir(&dir.join("brain"), options).unwrap()
}

fn put(store: &Store, slug: &str) -> Result<()> {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": "body"
    }))
    .unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();
    store.put_page(slug, &input, &opts).map(|_| ())
}

fn fenced(r: Result<()>) {
    let e = r.expect_err("the write went through the fence");
    assert_eq!(e.code, error::ENGINE_SWAP_WRITE_FENCED, "{}", e.message);
}

#[test]
fn a_fence_refuses_writes_survives_a_reopen_and_lifts_only_for_its_run() {
    let d = dir("swap-fence-basic");
    let store = open(&d, false);
    put(&store, "notes/before").unwrap();
    assert_eq!(store.swap_fence().unwrap(), None);
    let f = store.install_swap_fence("run-a").unwrap();
    assert_eq!(f.state, SwapFenceState::Fenced);
    fenced(put(&store, "notes/during"));
    fenced(store.set_config("x", "1").map(|_| ()));
    // Idempotent for the same run; another run cannot take it while it is fenced.
    assert_eq!(
        store.install_swap_fence("run-a").unwrap().state,
        SwapFenceState::Fenced
    );
    assert_eq!(
        store.install_swap_fence("run-b").unwrap_err().code,
        error::INVALID_STATE
    );
    assert_eq!(
        store.accept_swap_fence("run-b").unwrap_err().code,
        error::INVALID_STATE
    );
    drop(store);

    // The marker is a record in the store: a new handle (a new process) gets the same refusal.
    let store = open(&d, false);
    assert_eq!(
        store.swap_fence().unwrap().unwrap().state,
        SwapFenceState::Fenced
    );
    fenced(put(&store, "notes/after-reopen"));
    assert!(
        store
            .read_page_title("default", "notes/during", None)
            .unwrap()
            .is_none()
    );

    let f = store.accept_swap_fence("run-a").unwrap();
    assert_eq!(f.state, SwapFenceState::Accepted);
    put(&store, "notes/after-accept").unwrap();
    // A resume of the same run keeps the acceptance; a later run replaces it.
    assert_eq!(
        store.install_swap_fence("run-a").unwrap().state,
        SwapFenceState::Accepted
    );
    assert_eq!(store.install_swap_fence("run-b").unwrap().run_id, "run-b");
    fenced(put(&store, "notes/second-run"));
    assert_eq!(
        store.install_swap_fence("bad id!").unwrap_err().code,
        error::INVALID_ARGUMENT
    );
    drop(store);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn an_optimistic_write_that_read_no_fence_runs_again_and_is_refused_when_the_fence_commits_first() {
    let d = dir("swap-fence-occ");
    let store = Arc::new(open(&d, true));
    put(&store, "notes/seed").unwrap();
    let (inside_tx, inside) = channel();
    let (release_tx, release) = channel::<()>();
    let runs = Arc::new(AtomicU32::new(0));
    let a = {
        let (store, runs) = (store.clone(), runs.clone());
        std::thread::spawn(move || {
            store.write(|tx| {
                tx.put(&crate::keys::meta("swap-fence-test"), b"from-a")?;
                if runs.fetch_add(1, Ordering::SeqCst) == 0 {
                    let _ = inside_tx.send(());
                    let _ = release.recv_timeout(Duration::from_secs(30));
                }
                Ok(())
            })
        })
    };
    inside.recv().unwrap();
    // A checked the fence (none) in its own transaction; the install commits before A does.
    store.install_swap_fence("run-a").unwrap();
    release_tx.send(()).unwrap();
    fenced(a.join().unwrap());
    assert_eq!(
        runs.load(Ordering::SeqCst),
        1,
        "the rerun is refused before f runs again"
    );
    assert_eq!(
        store
            .read()
            .unwrap()
            .get(&crate::keys::meta("swap-fence-test"))
            .unwrap(),
        None
    );
    drop(store);
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn an_explicit_transaction_open_before_the_install_finishes_first_and_every_later_statement_is_refused()
 {
    for concurrent in [false, true] {
        let d = dir(&format!("swap-fence-tx-{concurrent}"));
        let store = Arc::new(open(&d, concurrent));
        let tx = store.begin_transaction(false).unwrap();
        let (done_tx, done) = channel();
        let installer = {
            let store = store.clone();
            std::thread::spawn(move || {
                let r = store.install_swap_fence("run-a");
                let _ = done_tx.send(());
                r
            })
        };
        // The transaction holds the store's exclusive writer: the install waits behind it.
        assert!(
            done.recv_timeout(Duration::from_millis(300)).is_err(),
            "the install committed inside an open transaction"
        );
        put(&tx, "notes/in-transaction").unwrap();
        tx.commit_transaction().unwrap();
        drop(tx);
        done.recv_timeout(Duration::from_secs(30)).unwrap();
        installer.join().unwrap().unwrap();
        assert!(
            store
                .read_page_title("default", "notes/in-transaction", None)
                .unwrap()
                .is_some()
        );
        // Opened after the install: its first statement is refused, and so is a plain write.
        let late = store.begin_transaction(false).unwrap();
        fenced(put(&late, "notes/late-transaction"));
        late.rollback_transaction().unwrap();
        drop(late);
        fenced(put(&store, "notes/late"));
        drop(store);
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[test]
fn a_call_made_as_the_run_writes_past_its_fence_only_and_nested_scopes_restore_the_outer_run() {
    let d = dir("swap-fence-with-run");
    let store = open(&d, false);
    store.install_swap_fence("run-w").unwrap();
    fenced(put(&store, "notes/outside"));
    with_run(Some("run-w"), || put(&store, "notes/as-the-run")).unwrap();
    fenced(with_run(Some("run-other"), || {
        put(&store, "notes/other-run")
    }));
    with_run(Some("run-w"), || {
        fenced(with_run(None, || put(&store, "notes/inner-no-run")));
        // The inner scope ended: this thread is the run again.
        put(&store, "notes/outer-again").unwrap();
    });
    fenced(put(&store, "notes/after-the-scope"));
    // A renewal scope ends with its call too.
    renewal(|| put(&store, "notes/in-a-renewal")).unwrap();
    fenced(put(&store, "notes/after-the-renewal"));
    let _ = std::fs::remove_dir_all(&d);
}
