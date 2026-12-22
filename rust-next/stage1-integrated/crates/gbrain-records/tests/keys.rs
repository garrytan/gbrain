//! `keys.bin`, its copies, backups and restores. Each test is one condition set for the key file.
use gbrain_records::access::Caller;
use gbrain_records::backup::{put_keys_back, restore, set_aside};
use gbrain_records::disk::Io;
use gbrain_records::engine::Engine;
use gbrain_records::keys::part;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Store};
use gbrain_wal::WalConfig;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

fn folder(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("records-keys-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    for f in ["", "a", "b", "rows"] {
        std::fs::create_dir_all(d.join(f)).unwrap();
    }
    d
}
fn with(d: &Path, store: Store) -> Result<Engine, Error> {
    Engine::with(
        d,
        store,
        WalConfig {
            segment_bytes: 1 << 20,
            ..WalConfig::default()
        },
    )
}
fn try_open(d: &Path) -> Result<Engine, Error> {
    with(d, Store::open(d, 16 << 20)?)
}
fn open(d: &Path) -> Engine {
    try_open(d).unwrap()
}
fn save(e: &Engine, slug: &str, text: &str, fields: serde_json::Value, to: &[&str]) -> u64 {
    let page = Page {
        source: "s".into(),
        slug: slug.into(),
        content_hash: text.into(),
        revision: text.into(),
        frontmatter: fields,
        ..Page::default()
    };
    let links = to
        .iter()
        .map(|t| {
            (
                t.to_string(),
                Link {
                    kind: "mentions".into(),
                    ..Link::default()
                },
            )
        })
        .collect();
    e.commit(
        &Change::PutPage {
            page,
            body: Body {
                truth: text.into(),
                timeline: String::new(),
            },
            chunks: vec![],
            links,
            entries: vec![],
            expected_revision: None,
            at: "t".into(),
        },
        None,
    )
    .unwrap()["page"]
        .as_u64()
        .unwrap()
}
fn text(e: &Engine, page: u64) -> Option<String> {
    e.store
        .snapshot()
        .unwrap()
        .unchecked()
        .get::<Body>(page, 0)
        .unwrap()
        .map(|b| b.truth)
}
fn purge(e: &Engine, page: u64) -> serde_json::Value {
    e.commit(&Change::PurgePage { page }, Some(&format!("purge {page}")))
        .unwrap()
}
fn why<T>(r: Result<T, Error>) -> String {
    match r {
        Err(Error::Refused(w) | Error::Storage(w)) => w,
        Err(e) => format!("{e:?}"),
        Ok(_) => panic!("not refused"),
    }
}
fn at(owner: u64) -> usize {
    (owner as usize + 3) * 40
}
fn bytes(p: &Path) -> Vec<u8> {
    std::fs::read(p).unwrap()
}

#[test]
fn a_missing_short_or_damaged_key_file_stops_the_start_and_no_key_is_changed() {
    let d = folder("damage");
    let (live, keys) = (d.join("live"), d.join("live/keys.bin"));
    let e = open(&live);
    let pages: Vec<u64> = (0..5)
        .map(|n| {
            save(
                &e,
                &format!("p{n}"),
                &format!("text {n}"),
                serde_json::json!({}),
                &[],
            )
        })
        .collect();
    e.checkpoint().unwrap();
    drop(e);
    let good = bytes(&keys);
    std::fs::remove_file(&keys).unwrap();
    assert!(why(try_open(&live)).starts_with("keys_missing"));
    assert!(
        !keys.exists(),
        "a new key file must never appear beside existing rows"
    );
    let whole = at(5) + 40;
    assert_eq!(good.len(), whole);
    let try_with = |content: &[u8]| {
        std::fs::write(&keys, content).unwrap();
        let r = Store::open(&live, 16 << 20).map(drop);
        if r.is_err() {
            assert_eq!(bytes(&keys), content);
        }
        r
    };
    for len in 0..whole {
        let w = why(try_with(&good[..len]));
        assert!(w.starts_with("keys_"), "cut to {len}: {w}");
    }
    // One header may be damaged, as a crash can leave it. Nothing else may.
    for i in 0..whole {
        let mut bad = good.clone();
        bad[i] ^= 1;
        match try_with(&bad) {
            Ok(()) => assert!((40..80).contains(&i), "byte {i} went unnoticed"),
            r => {
                let w = why(r);
                assert!(w.starts_with("keys_damaged"), "byte {i}: {w}")
            }
        }
    }
    let mut empty = good.clone();
    empty[at(3)..at(3) + 40].fill(0);
    assert!(why(try_with(&empty)).contains("page or fact 3"));
    try_with(&good).unwrap();
    let e = open(&live);
    for (n, p) in pages.iter().enumerate() {
        assert_eq!(text(&e, *p).unwrap(), format!("text {n}"));
    }
}

#[test]
fn the_wrong_keys_are_refused() {
    let d = folder("wrong");
    let (live, keys) = (d.join("live"), d.join("live/keys.bin"));
    let e = open(&live);
    let p = save(&e, "p", "one", serde_json::json!({}), &[]);
    save(&e, "q", "two", serde_json::json!({}), &[]);
    e.checkpoint().unwrap();
    let before = bytes(&keys);
    purge(&e, p);
    drop(e);
    let good = bytes(&keys);
    std::fs::write(&keys, before).unwrap();
    assert!(
        why(try_open(&live)).starts_with("keys_too_old"),
        "keys from before a purge"
    );
    let other = open(&d.join("other"));
    for n in 0..4 {
        save(&other, &format!("o{n}"), "x", serde_json::json!({}), &[]);
    }
    drop(other);
    std::fs::copy(d.join("other/keys.bin"), &keys).unwrap();
    assert!(why(try_open(&live)).starts_with("keys_of_another_brain"));
    std::fs::write(&keys, good).unwrap();
    open(&live);
    std::fs::remove_file(live.join("records.redb")).unwrap();
    assert!(why(try_open(&live)).starts_with("rows_missing"));
}

#[test]
fn a_purge_is_unfinished_until_every_known_copy_has_followed() {
    let d = folder("unreached").canonicalize().unwrap();
    let (live, near, far) = (d.join("live"), d.join("a/keys.bin"), d.join("b/keys.bin"));
    let e = open(&live);
    for c in [&near, &far] {
        assert!(
            e.store
                .add_key_copy(c)
                .unwrap()
                .unwrap()
                .contains("same disk")
        );
    }
    let (p, q) = (
        save(&e, "p", "one", serde_json::json!({}), &[]),
        save(&e, "q", "two", serde_json::json!({}), &[]),
    );
    e.checkpoint().unwrap();
    let key = bytes(&far)[at(p)..at(p) + 32].to_vec();
    assert!(key != [0; 32] && bytes(&near) == bytes(&far));
    std::fs::rename(d.join("b"), d.join("away")).unwrap();
    let answer = purge(&e, p);
    let waits = |a: &serde_json::Value| {
        a["finished"] == false
            && a["copies_not_updated"].as_array().unwrap().len() == 1
            && a["copies_not_updated"][0]
                .as_str()
                .unwrap()
                .starts_with(&*far.canonicalize().unwrap_or(far.clone()).to_string_lossy())
    };
    assert!(waits(&answer), "{answer}");
    assert!(
        text(&e, p).is_none(),
        "the page is gone at once all the same"
    );
    assert!(
        !bytes(&near).windows(32).any(|w| w == key)
            && !bytes(&live.join("keys.bin")).windows(32).any(|w| w == key)
    );
    // Killed, not closed.
    e.store.io.fail_after.store(0, Relaxed);
    drop(e);
    let e = open(&live);
    assert!(
        e.store.unfinished_copies().unwrap().len() == 1
            && purge(&e, p)["copies_not_updated"].as_array().unwrap().len() == 1,
        "still said after a restart, and only of the copy it is true of"
    );
    e.checkpoint().unwrap();
    assert!(waits(&purge(&e, p)), "and to whoever asks again");
    assert!(!far.exists(), "a missing copy is never made anew");
    std::fs::rename(d.join("away"), d.join("b")).unwrap();
    assert_eq!(
        bytes(&far)[at(p)..at(p) + 32],
        key,
        "control: the copy that was away still had the key"
    );
    let answer = purge(&e, p);
    assert!(
        answer["finished"] == true && answer["copies_not_updated"].as_array().unwrap().is_empty(),
        "{answer}"
    );
    assert!(!bytes(&far).windows(32).any(|w| w == key) && bytes(&far) == bytes(&near));
    assert_eq!(text(&e, q).unwrap(), "two");
    // It is known to have followed, so being away again changes nothing, now or after a restart.
    e.checkpoint().unwrap();
    std::fs::rename(d.join("b"), d.join("away")).unwrap();
    drop(e);
    let e = open(&live);
    assert!(
        e.store.unfinished_copies().unwrap().is_empty()
            && !e
                .store
                .copies()
                .iter()
                .find(|c| c.path.ends_with("b/keys.bin"))
                .unwrap()
                .current
    );
    std::fs::rename(d.join("away"), d.join("b")).unwrap();
    // Back again after a restart instead: the start brings it up to date by itself.
    std::fs::rename(d.join("b"), d.join("away")).unwrap();
    assert!(waits(&purge(&e, q)));
    drop(e);
    std::fs::rename(d.join("away"), d.join("b")).unwrap();
    assert!(open(&live).store.unfinished_copies().unwrap().is_empty());
    assert!(bytes(&far) == bytes(&near));
}

#[test]
fn a_brain_put_back_from_before_a_purge_is_refused_when_a_copy_knows_better() {
    let d = folder("rolled-back");
    let live = d.join("live");
    let e = open(&live);
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    let p = save(&e, "p", "one", serde_json::json!({}), &[]);
    e.checkpoint().unwrap();
    drop(e);
    let old: Vec<_> = ["records.redb", "keys.bin"]
        .iter()
        .map(|f| (live.join(f), bytes(&live.join(f))))
        .collect();
    let e = open(&live);
    purge(&e, p);
    drop(e);
    for (f, b) in old {
        std::fs::write(f, b).unwrap();
    }
    assert!(why(Store::open(&live, 16 << 20)).starts_with("keys_too_old"));
}

#[test]
fn a_backup_needs_a_current_copy_of_the_keys_and_says_what_is_wrong() {
    let d = folder("backup");
    let (live, rows) = (d.join("live"), d.join("rows/monday.redb"));
    let e = open(&live);
    let (p, q) = (
        save(&e, "p", "one", serde_json::json!({}), &[]),
        save(&e, "q", "two", serde_json::json!({}), &[]),
    );
    assert!(why(e.store.backup(&rows)).starts_with("no_key_copy") && !rows.exists());
    assert!(why(e.store.add_key_copy(&live.join("copy.bin"))).contains("own folder"));
    std::fs::write(d.join("a/notes"), "mine").unwrap();
    assert!(why(e.store.add_key_copy(&d.join("a/notes"))).contains("not a copy"));
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    assert!(why(e.store.backup(&d.join("a/monday.redb"))).contains("in this folder"));
    // Saved after the last checkpoint, so the copy hasn't got its key yet.
    let late = save(&e, "late", "three", serde_json::json!({}), &[]);
    let b = e.store.backup(&rows).unwrap();
    assert!(b.keys.len() == 1 && b.warnings.is_empty(), "{b:?}");
    assert!(why(restore(&rows, &d.join("nowhere"), &d.join("r"))).starts_with("keys_missing"));
    let r = restore(&rows, &b.keys[0], &d.join("r")).unwrap();
    assert!(r.rows == 6 && r.purged == 0);
    let r = open(&d.join("r"));
    assert_eq!(
        [p, q, late].map(|x| text(&r, x).unwrap()),
        ["one", "two", "three"]
    );
    assert!(
        r.store.copies().is_empty(),
        "the restored brain must not write to the copies of the original"
    );
    drop(r);
    // Somebody keeps an older key file, and one of two copies is away.
    e.store.add_key_copy(&d.join("b/keys.bin")).unwrap();
    std::fs::copy(d.join("a/keys.bin"), d.join("rows/keys-old.bin")).unwrap();
    purge(&e, p);
    std::fs::remove_file(d.join("b/keys.bin")).unwrap();
    let b = e.store.backup(&d.join("rows/tuesday.redb")).unwrap();
    assert!(
        b.keys.len() == 1
            && b.warnings.len() == 2
            && b.warnings[0].contains("not current")
            && b.warnings[1].contains("keys-old.bin"),
        "{b:?}"
    );
    std::fs::rename(d.join("a/keys.bin"), d.join("a/gone")).unwrap();
    assert!(why(e.store.backup(&d.join("rows/wednesday.redb"))).starts_with("no_current_key_copy"));
    // Rows on their own open nothing.
    std::fs::create_dir_all(d.join("only-rows")).unwrap();
    std::fs::copy(&rows, d.join("only-rows/records.redb")).unwrap();
    assert!(
        why(try_open(&d.join("only-rows"))).starts_with("keys_missing")
            && !d.join("only-rows/keys.bin").exists()
    );
}

#[test]
fn a_restore_opens_every_row_before_it_says_it_worked() {
    let d = folder("every-row");
    let e = open(&d.join("live"));
    for n in 0..20 {
        save(
            &e,
            &format!("p{n}"),
            &format!("text {n} {}", "x".repeat(n * 50)),
            serde_json::json!({}),
            &[],
        );
    }
    let fact = e
        .commit(
            &Change::PutFact {
                fact: Fact {
                    source: "s".into(),
                    text: "a fact".into(),
                    ..Fact::default()
                },
                page: None,
                about: None,
            },
            None,
        )
        .unwrap()["fact"]
        .as_u64()
        .unwrap();
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
    let whole = bytes(&b.rows);
    let to = d.join("restored");
    let (mut refused, mut unused) = (0, 0);
    // All over the file, and wherever a lookup may say page 3.
    let mut places: Vec<usize> = (0..whole.len()).step_by(whole.len() / 400).collect();
    places.extend((0..whole.len() - 8).filter(|i| whole[*i..*i + 8] == 3_u64.to_le_bytes()));
    for i in places {
        let mut bad = whole.clone();
        bad[i] ^= 1;
        std::fs::write(&b.rows, bad).unwrap();
        match restore(&b.rows, &b.keys[0], &to) {
            Ok(_) => {
                unused += 1;
                let r = open(&to);
                for n in 1..21 {
                    assert_eq!(
                        r.store
                            .snapshot()
                            .unwrap()
                            .unchecked()
                            .page_at("s", &format!("p{}", n - 1))
                            .unwrap(),
                        Some(n),
                        "byte {i} made a name lead elsewhere"
                    );
                    assert_eq!(
                        text(&r, n).unwrap(),
                        text(&e, n).unwrap(),
                        "byte {i} changed page {n} and nobody noticed"
                    );
                }
                drop(r);
                std::fs::remove_dir_all(&to).unwrap();
            }
            _ => {
                refused += 1;
                assert!(!to.exists());
            }
        }
    }
    println!("{refused} damaged backups refused, {unused} with damage in unused space or repaired");
    assert!(refused > 20);
    std::fs::write(&b.rows, whole).unwrap();
    // A whole key that isn't the right one. Only opening the rows can tell, and nothing else at a start reads a fact.
    let good = bytes(&b.keys[0]);
    let mut wrong = good.clone();
    let key = [7; 32];
    wrong[at(fact)..at(fact) + 32].copy_from_slice(&key);
    wrong[at(fact) + 32..at(fact) + 40].copy_from_slice(
        &Sha256::new()
            .chain_update(b"GBKEYS1\n")
            .chain_update(fact.to_le_bytes())
            .chain_update(key)
            .finalize()[..8],
    );
    std::fs::write(&b.keys[0], &wrong).unwrap();
    assert!(
        why(restore(&b.rows, &b.keys[0], &to)).contains(&format!("page or fact {fact}"))
            && !to.exists()
    );
    std::fs::write(&b.keys[0], good).unwrap();
    restore(&b.rows, &b.keys[0], &to).unwrap();
    assert!(!part(&to).exists());
}

#[test]
fn rows_older_than_a_purge_come_back_as_if_it_had_been_made_in_them() {
    let d = folder("old-rows");
    let e = open(&d.join("live"));
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    let none = || serde_json::json!({});
    let secret = save(
        &e,
        "secret",
        "secret",
        serde_json::json!({ "readable_by": ["alice"] }),
        &[],
    );
    let atom = save(
        &e,
        "atoms/x",
        "atom",
        serde_json::json!({ "derived_from": "secret", "visibility": "world" }),
        &[],
    );
    let near = save(&e, "near", "near", none(), &["secret"]);
    let fact = |page: Option<&str>, about: Option<&str>, text: &str| {
        e.commit(
            &Change::PutFact {
                fact: Fact {
                    source: "s".into(),
                    subject: "x".into(),
                    text: text.into(),
                    ..Fact::default()
                },
                page: page.map(Into::into),
                about: about.map(Into::into),
            },
            None,
        )
        .unwrap()["fact"]
            .as_u64()
            .unwrap()
    };
    let (on, about) = (
        fact(Some("secret"), None, "on it"),
        fact(Some("near"), Some("secret"), "about it"),
    );
    let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
    std::fs::copy(d.join("a/keys.bin"), d.join("b/unknown")).unwrap();
    purge(&e, secret);
    let later = save(&e, "later", "later", none(), &[]);
    purge(&e, later);
    let r = restore(&b.rows, &b.keys[0], &d.join("r")).unwrap();
    assert_eq!(
        (r.purged, r.closed, r.warning),
        (2, vec![("s".to_owned(), "atoms/x".to_owned())], None)
    );
    // Keys that nobody told the brain about are refused while a known copy can be asked. Otherwise they still open what was purged: no program can stop that, but the restore says it may have happened.
    assert!(
        why(restore(&b.rows, &d.join("b/unknown"), &d.join("old"))).starts_with("keys_too_old")
    );
    std::fs::rename(d.join("a"), d.join("away")).unwrap();
    let old = restore(&b.rows, &d.join("b/unknown"), &d.join("old")).unwrap();
    assert!(old.purged == 0 && old.warning.unwrap().contains("it is back"));
    assert_eq!(text(&open(&d.join("old")), secret).unwrap(), "secret");
    let back = open(&d.join("r"));
    let v = back.store.snapshot().unwrap();
    assert!(
        v.unchecked().page_at("s", "secret").unwrap().is_none()
            && v.unchecked().backlinks(secret).unwrap().is_empty()
            && v.unchecked().facts_of(secret).unwrap().is_empty()
    );
    assert!(
        v.unchecked().children::<Link>(near).unwrap().is_empty()
            && v.unchecked().get::<Fact>(on, 0).unwrap().is_none()
    );
    assert_eq!(
        v.unchecked().get::<Fact>(about, 0).unwrap().unwrap().about,
        0
    );
    let who = gbrain_records::access::Caller::member("bob");
    back.commit(
        &Change::PutMember(Member {
            id: "bob".into(),
            ..Member::default()
        }),
        None,
    )
    .unwrap();
    let set = back.store.newest().readable(&who).unwrap();
    assert_eq!(
        (set.contains(atom as u32), set.contains(near as u32)),
        (false, true)
    );
    let new = save(&back, "new", "new", none(), &["near"]);
    assert!(
        new > later,
        "a number that was used after the backup is not used again"
    );
    assert_eq!(text(&back, new).unwrap(), "new");
}

#[test]
fn a_damaged_key_file_is_replaced_by_a_copy_and_destroyed_only_once_the_copy_works() {
    let d = folder("put-back");
    let (live, keys) = (d.join("live"), d.join("live/keys.bin"));
    let e = open(&live);
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    let p = save(&e, "p", "one", serde_json::json!({}), &[]);
    e.checkpoint().unwrap();
    assert!(why(put_keys_back(&live, &d.join("a/keys.bin"))).contains("another process"));
    std::fs::copy(d.join("a/keys.bin"), d.join("b/older")).unwrap();
    let q = save(&e, "q", "two", serde_json::json!({}), &[]);
    purge(&e, p);
    drop(e);
    let mut bad = bytes(&keys);
    bad[at(q)] ^= 1;
    std::fs::write(&keys, &bad).unwrap();
    assert!(try_open(&live).is_err());
    assert!(why(put_keys_back(&live, &d.join("b/older"))).starts_with("keys_too_old"));
    assert!(
        bytes(&keys) == bad && !set_aside(&live).exists() && !part(&keys).exists(),
        "a copy that doesn't work leaves everything as it was"
    );
    // Cut short after the copy was put in place: starting finishes it, and so does trying again.
    for again in [false, true] {
        std::fs::write(&keys, &bad).unwrap();
        std::fs::rename(&keys, set_aside(&live)).unwrap();
        if again {
            put_keys_back(&live, &d.join("a/keys.bin")).unwrap();
        } else {
            std::fs::copy(d.join("a/keys.bin"), &keys).unwrap();
        }
        assert_eq!(text(&open(&live), q).unwrap(), "two");
        assert!(!set_aside(&live).exists());
    }
    std::fs::remove_file(&keys).unwrap();
    put_keys_back(&live, &d.join("a/keys.bin")).unwrap();
    assert_eq!(text(&open(&live), q).unwrap(), "two");
}

/// Two known copies and the brain's own. Losing one of the three loses nothing, and losing all of them loses the brain.
#[test]
fn losing_one_copy_of_the_keys_loses_nothing() {
    let d = folder("lose-one");
    let (live, copies) = (d.join("live"), [d.join("a/keys.bin"), d.join("b/keys.bin")]);
    let e = open(&live);
    for c in &copies {
        e.store.add_key_copy(c).unwrap();
    }
    let (p, q) = (
        save(&e, "p", "one", serde_json::json!({}), &[]),
        save(&e, "q", "two", serde_json::json!({}), &[]),
    );
    let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
    for lost in &copies {
        std::fs::remove_file(lost).unwrap();
        if *lost == copies[0] {
            assert_eq!(purge(&e, p)["finished"], false);
        }
        // The owner says it is gone for good, and names a new place.
        e.store.forget_key_copy(lost).unwrap();
        e.store.add_key_copy(lost).unwrap();
        e.store.update_copies().unwrap();
        assert!(
            e.store.unfinished_copies().unwrap().is_empty()
                && purge(&e, p)["finished"] == true
                && bytes(&copies[0])[80..] == bytes(&copies[1])[80..]
        );
    }
    // The same path that named it, through a link or not, takes it out again.
    std::os::unix::fs::symlink(d.join("b"), d.join("link")).unwrap();
    e.store.forget_key_copy(&d.join("link/keys.bin")).unwrap();
    assert!(
        e.store.copies().len() == 1
            && why(e.store.forget_key_copy(&copies[1])).contains("not a known copy")
    );
    e.store.add_key_copy(&d.join("link/keys.bin")).unwrap();
    e.store.update_copies().unwrap();
    drop(e);
    std::fs::remove_file(live.join("keys.bin")).unwrap();
    put_keys_back(&live, &copies[0]).unwrap();
    assert_eq!(text(&open(&live), q).unwrap(), "two");
    // The brain itself is lost, and one copy with it.
    std::fs::remove_dir_all(&live).unwrap();
    std::fs::remove_file(&copies[0]).unwrap();
    assert_eq!(restore(&b.rows, &copies[1], &live).unwrap().purged, 1);
    let e = open(&live);
    assert!(text(&e, q).unwrap() == "two" && text(&e, p).is_none());
    drop(e);
    for f in [&copies[1], &live.join("keys.bin")] {
        std::fs::remove_file(f).unwrap();
    }
    assert!(
        why(try_open(&live)).starts_with("keys_missing")
            && why(restore(&b.rows, &copies[1], &d.join("r"))).starts_with("keys_missing")
    );
}

/// Making a brain, adding a copy, saving and backing up, stopped at every disk step: cleanly, with all but the end of the write done, and with only the second half.
#[test]
fn stopping_while_keys_or_copies_are_made_leaves_a_brain_that_opens() {
    let mut step = 0;
    loop {
        let d = folder(&format!("stop-{step}"));
        let (live, copy) = (d.join("live"), d.join("a/keys.bin"));
        let io = Arc::new(Io::default());
        io.fail_after.store(step / 3, Relaxed);
        io.tear.store((step % 3) as u8, Relaxed);
        let run = || -> Result<(), Error> {
            let e = with(&live, Store::open_with(&live, 16 << 20, io.clone())?)?;
            e.store.add_key_copy(&copy)?;
            for n in 0..3 {
                e.commit(
                    &Change::PutFact {
                        fact: Fact {
                            source: "s".into(),
                            text: format!("{n}"),
                            ..Fact::default()
                        },
                        page: None,
                        about: None,
                    },
                    None,
                )?;
            }
            e.store.backup(&d.join("rows/r.redb"))?;
            Ok(())
        };
        let done = run().is_ok();
        let e = open(&live);
        if e.store.copies().is_empty() {
            e.store.add_key_copy(&copy).unwrap();
        }
        assert!(
            e.store.unfinished_copies().unwrap().is_empty(),
            "step {step}"
        );
        let b = e.store.backup(&d.join("rows/again.redb")).unwrap();
        restore(&b.rows, &b.keys[0], &d.join("r")).unwrap();
        for p in [&copy, &live.join("keys.bin")] {
            assert!(
                !part(p).exists(),
                "half a key file is left after step {step}"
            );
        }
        drop(e);
        std::fs::remove_dir_all(&d).unwrap();
        if done {
            break;
        }
        step += 1;
    }
    println!("stopped at {} steps", step / 3);
    assert!(step > 90);
}

/// A restored brain gives out the numbers the original does too, with other keys. Were they to share a copy, each would overwrite the other's keys.
#[test]
fn a_restored_brain_and_its_original_never_share_a_copy_of_the_keys() {
    let d = folder("two-brains");
    let (live, second, copy) = (d.join("live"), d.join("second"), d.join("a/keys.bin"));
    let e = open(&live);
    e.store.add_key_copy(&copy).unwrap();
    let p = save(&e, "p", "one", serde_json::json!({}), &[]);
    let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
    restore(&b.rows, &copy, &second).unwrap();
    let r = open(&second);
    let before = bytes(&copy);
    assert!(
        r.store.copies().is_empty()
            && why(r.store.add_key_copy(&copy)).contains("not a copy of this brain's keys")
            && bytes(&copy) == before
    );
    r.store.add_key_copy(&d.join("b/keys.bin")).unwrap();
    let (mine, theirs) = (
        save(&e, "q", "mine", serde_json::json!({}), &[]),
        save(&r, "q", "theirs", serde_json::json!({}), &[]),
    );
    assert_eq!(mine, theirs, "control: the same number for two pages");
    assert_eq!(purge(&r, p)["finished"], true);
    for x in [&e, &r] {
        x.checkpoint().unwrap();
    }
    let rows = r.store.backup(&d.join("rows/second.redb")).unwrap().rows;
    drop((e, r));
    assert_eq!(
        text(&open(&live), p).unwrap(),
        "one",
        "a purge in one says nothing about the other"
    );
    // The keys of one don't open the other, whichever way they get there.
    for (brain, keys) in [(&live, d.join("b/keys.bin")), (&second, copy.clone())] {
        let own = bytes(&brain.join("keys.bin"));
        assert!(
            why(put_keys_back(brain, &keys)).starts_with("keys_of_another_brain")
                && bytes(&brain.join("keys.bin")) == own
        );
    }
    assert!(restore(&rows, &copy, &d.join("mixed")).is_err() && !d.join("mixed").exists());
    // The other way round it works: older rows of the original with the newer keys of the restored brain. What that one purged stays purged.
    assert_eq!(
        restore(&b.rows, &d.join("b/keys.bin"), &d.join("third"))
            .unwrap()
            .purged,
        1
    );
}

#[test]
fn a_backup_never_lands_on_a_brain() {
    let d = folder("onto");
    let (live, other) = (d.join("live"), d.join("other"));
    let e = open(&live);
    drop(open(&other));
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    save(&e, "p", "one", serde_json::json!({}), &[]);
    e.checkpoint().unwrap();
    std::os::unix::fs::symlink(&live, d.join("link")).unwrap();
    for at in [
        "live/records.redb",
        "live/keys.bin",
        "live/new.redb",
        "link/records.redb",
        "other/records.redb",
    ] {
        let was = std::fs::read(d.join(at)).ok();
        assert!(
            matches!(e.store.backup(&d.join(at)), Err(Error::Refused(_)))
                && std::fs::read(d.join(at)).ok() == was,
            "{at}"
        );
    }
    e.store.backup(&d.join("rows/r.redb")).unwrap();
}

/// A link that leads back to the brain's own keys is no copy of them, whether it is there from the start or takes a copy's place later.
#[test]
fn a_link_to_the_brains_own_keys_is_no_copy() {
    let d = folder("links");
    let (live, own) = (d.join("live"), d.join("live/keys.bin"));
    let e = open(&live);
    std::fs::create_dir(d.join("c")).unwrap();
    save(&e, "p", "one", json!({}), &[]);
    std::os::unix::fs::symlink(&own, d.join("a/keys.bin")).unwrap();
    std::fs::hard_link(&own, d.join("b/keys.bin")).unwrap();
    let before = bytes(&own);
    for (copy, says) in [("a", "is a link"), ("b", "own files")] {
        let said = why(e.store.add_key_copy(&d.join(copy).join("keys.bin")));
        assert!(said.contains(says) && e.store.copies().is_empty(), "{said}");
    }
    assert!(
        why(e.store.backup(&d.join("rows/r"))).starts_with("no_key_copy") && bytes(&own) == before
    );
    // Two names of one copy count once.
    let copy = d.join("c/keys.bin");
    e.store.add_key_copy(&copy).unwrap();
    std::fs::hard_link(&copy, d.join("c/again.bin")).unwrap();
    assert!(why(e.store.add_key_copy(&d.join("c/again.bin"))).contains("known already"));
    assert_eq!(
        e.store.backup(&d.join("rows/r")).unwrap().keys.len(),
        1,
        "control"
    );
    for link in [
        std::os::unix::fs::symlink::<&Path, &Path>,
        std::fs::hard_link,
    ] {
        std::fs::remove_file(&copy).unwrap();
        link(&own, &copy).unwrap();
        let said = why(e.store.backup(&d.join("rows/r")));
        assert!(
            said.starts_with("no_current_key_copy") && said.contains("own files"),
            "{said}"
        );
    }
    // Also when the whole folder has become a link to the brain's.
    std::fs::remove_dir_all(d.join("c")).unwrap();
    std::os::unix::fs::symlink(&live, d.join("c")).unwrap();
    assert!(why(e.store.backup(&d.join("rows/r"))).contains("own files"));
    assert!(bytes(&own)[160..] == before[160..] && text(&e, 1).is_some_and(|t| t == "one"));
}

/// Whoever asks for a purge, the old backup opens neither the page nor the fact with any copy of the keys the brain knows.
#[test]
fn after_a_purge_by_any_kind_of_caller_an_old_backup_does_not_open_what_was_purged() {
    let member = Caller::member("alice");
    let callers = [
        ("no caller", None),
        ("the command line", Some(Caller::local())),
        ("the owner", Some(Caller::member("owner"))),
        ("a member", Some(member.clone())),
        (
            "a member limited to sources",
            Some(Caller {
                sources: Some(["s".to_owned()].into()),
                private_sources: ["s".to_owned()].into(),
                ..member.clone()
            }),
        ),
        (
            "a member writing",
            Some(Caller {
                writing: true,
                ..member
            }),
        ),
        ("a caller without a name", Some(Caller::default())),
    ];
    let d = folder("named-purge");
    let e = open(&d.join("brain"));
    let copy = d.join("a/keys.bin");
    e.store.add_key_copy(&copy).unwrap();
    e.commit(
        &Change::PutSettings(Settings {
            owner: "owner".into(),
            ..Settings::default()
        }),
        None,
    )
    .unwrap();
    for id in ["alice", "owner"] {
        e.commit(
            &Change::PutMember(Member {
                id: id.into(),
                ..Member::default()
            }),
            None,
        )
        .unwrap();
    }
    let made: Vec<_> = callers
        .iter()
        .map(|(who, _)| {
            let fact = Fact {
                source: "s".into(),
                subject: "p".into(),
                text: format!("fact for {who}"),
                ..Fact::default()
            };
            (
                save(
                    &e,
                    &format!("page for {who}"),
                    &format!("text for {who}"),
                    json!({}),
                    &[],
                ),
                e.commit(
                    &Change::PutFact {
                        fact,
                        page: None,
                        about: None,
                    },
                    None,
                )
                .unwrap()["fact"]
                    .as_u64()
                    .unwrap(),
            )
        })
        .collect();
    let kept = save(&e, "kept", "kept text", json!({}), &[]);
    let old = e.store.backup(&d.join("rows/r.redb")).unwrap();
    for (n, ((who, caller), (page, fact))) in callers.into_iter().zip(&made).enumerate() {
        for (owner, change) in [
            (*page, Change::PurgePage { page: *page }),
            (
                *fact,
                Change::PurgeFact {
                    source: "s".into(),
                    subject: "p".into(),
                    text: format!("fact for {who}"),
                },
            ),
        ] {
            let answer = e
                .commit(
                    &match &caller {
                        Some(c) => Change::By {
                            caller: c.clone(),
                            change: Box::new(change),
                        },
                        None => change,
                    },
                    None,
                )
                .unwrap();
            assert_eq!(
                (&answer["finished"], &answer["copies_not_updated"]),
                (&json!(true), &json!([])),
                "{who}"
            );
            for keys in [&d.join("brain/keys.bin"), &copy] {
                assert_eq!(
                    bytes(keys)[at(owner)..][..32],
                    [0; 32],
                    "{who}: the key of {owner} is still in {}",
                    keys.display()
                );
            }
        }
        let to = d.join(format!("restored-{n}"));
        restore(&old.rows, &copy, &to).unwrap();
        let r = open(&to);
        assert_eq!(
            (
                text(&r, *page),
                r.store
                    .snapshot()
                    .unwrap()
                    .unchecked()
                    .get::<Fact>(*fact, 0)
                    .unwrap()
            ),
            (None, None),
            "{who}"
        );
        assert_eq!(text(&r, kept).as_deref(), Some("kept text"), "control");
    }
}

/// The keys are newer than the rows, and one that only the rows' successors used is damaged.
#[test]
fn a_restored_brain_opens_although_a_later_pages_key_is_damaged() {
    let d = folder("later-damage");
    let e = open(&d.join("brain"));
    e.store.add_key_copy(&d.join("a/keys.bin")).unwrap();
    let p = save(&e, "p", "text of p", json!({}), &[]);
    let old = e.store.backup(&d.join("rows/r.redb")).unwrap();
    let q = save(&e, "q", "text of q", json!({}), &[]);
    let r = save(&e, "r", "text of r", json!({}), &[]);
    e.checkpoint().unwrap();
    let copy = d.join("b/keys.bin");
    let mut keys = bytes(&d.join("brain/keys.bin"));
    keys[at(q) + 3] ^= 1;
    std::fs::write(&copy, keys).unwrap();
    assert_eq!(
        restore(&old.rows, &copy, &d.join("restored"))
            .unwrap()
            .purged,
        0
    );
    let e = open(&d.join("restored"));
    assert_eq!(text(&e, p).as_deref(), Some("text of p"));
    assert!(save(&e, "new", "new", json!({}), &[]) > r);
    drop(e);
    open(&d.join("restored"));
}
