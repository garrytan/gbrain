mod common;

use common::{Random, Temp, all_bytes, every, holds, plain, again, of};
use gbrain_search::{Indexes, Pages, words, Origin};
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

const DIMS: usize = 64;

/// Two embedding columns on the same chunks, facts, and a page's takes. The old index kept one vector for each chunk number, so a second
/// column, or a fact with the same number as a chunk, replaced the first.
#[test]
fn columns_facts_and_takes_never_replace_each_other() {
    let (temp, mut r) = (Temp::new(), Random(1));
    let columns = [("chunks", DIMS), ("chunks_large", 128), ("facts", DIMS), ("takes", DIMS)];
    let small: Vec<_> = (0..96).map(|_| r.vector(DIMS)).collect();
    let large: Vec<_> = (0..24).map(|_| r.vector(128)).collect();
    {
        let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
        for i in 0..24 {
            index.put_vectors("chunks", 7, 1, &plain(&[(i, &small[i as usize])])).unwrap();
            index.put_vectors("chunks_large", 7, 1, &plain(&[(i, &large[i as usize])])).unwrap();
            index.put_vectors("facts", 100 + i, 1, &plain(&[(0, &small[24 + i as usize])])).unwrap();
            index.put_vectors("takes", 7, 1, &plain(&[(i, &small[48 + i as usize])])).unwrap();
        }
        index.flush().unwrap();
        assert!(index.put_vectors("chunks_large", 7, 1, &plain(&[(0, &small[0])])).is_err());
        assert!(index.put_vectors("missing", 7, 1, &plain(&[(0, &small[0])])).is_err());
    }
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    assert_eq!(columns.map(|(c, _)| index.column(c).unwrap().len()), [24; 4]);
    for i in 0..24_u32 {
        let first = |column: &str, v: &[f32]| index.search_vectors(column, v, every(), 1).unwrap().hits[0];
        for (column, page, number, v) in [("chunks", 7, i, &small[i as usize]), ("chunks_large", 7, i, &large[i as usize]), ("facts", 100 + i, 0, &small[24 + i as usize]), ("takes", 7, i, &small[48 + i as usize])] {
            let hit = first(column, v);
            assert!((hit.page, hit.number) == (page, number) && hit.score > 0.999, "{column} {i}");
        }
    }
    index.purge(&[7, 101]).unwrap();
    assert_eq!(columns.map(|(c, _)| index.column(c).unwrap().len()), [0, 0, 23, 0]);

    // A column can be dropped, and the others stay.
    drop(index);
    ["chunks", "chunks_large"].iter().for_each(|c| std::fs::remove_dir_all(temp.0.join(format!("vectors-{c}"))).unwrap());
    let index = Indexes::open(&temp.0, of(1), &columns[2..]).unwrap();
    assert_eq!(index.column("facts").unwrap().len(), 23);
    assert!(Indexes::open(&temp.0, of(1), &[("../up", 64)]).is_err());
}

#[test]
fn an_unchecked_or_damaged_index_says_so() {
    let temp = Temp::new();
    let columns = [("chunks", DIMS)];
    let v = Random(1).vector(DIMS);
    let open = || Indexes::open(&temp.0, of(1), &columns).unwrap();
    let complete = |i: &Indexes| [i.search_text("whale", every(), 5).unwrap().complete, i.search_vectors("chunks", &v, every(), 5).unwrap().complete];
    {
        let index = open();
        assert_eq!(complete(&index), [false; 2]);
        index.checked().unwrap();
        for page in 0..3 {
            index.put_text(page, 1, &[(0, "blue whale")]).unwrap();
            index.put_vectors("chunks", page, 1, &plain(&[(0, &v)])).unwrap();
        }
        index.flush().unwrap();
        assert_eq!(complete(&index), [true; 2]);
    }
    let index = open();
    assert_eq!(complete(&index), [false; 2]);
    index.checked().unwrap();
    // A vector goes bad on disk while the index is open: the search that meets it says so, and shows nothing wrong.
    let path = temp.0.join("vectors-chunks/vectors");
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[40] ^= 0x55;
    std::fs::write(&path, bytes).unwrap();
    let found = index.search_vectors("chunks", &v, every(), 5).unwrap();
    assert!(found.hits.len() == 2 && !found.complete);
    assert_eq!(complete(&index), [true, false]);
    index.purge(&[0]).unwrap();
}

/// A reader finds an edited page in its old version or its new one, never in both or neither. Pages below 500 are purged as well.
#[test]
fn readers_never_see_a_mix_while_pages_are_saved_flushed_and_purged() {
    let temp = Temp::new();
    let index = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
    let vector = |page: u32, lsn: u64| Random(u64::from(page) << 32 | lsn).vector(DIMS);
    let put = |page: u32, lsn: u64| {
        index.put_text(page, lsn, &[(0, &format!("everywhere page{page} version{lsn}")), (1, "everywhere second")]).unwrap();
        index.put_vectors("chunks", page, lsn, &plain(&[(0, &vector(page, lsn))])).unwrap();
    };
    (0..1500).for_each(|p| put(p, 1));
    index.flush().unwrap();
    let still: Pages = (1000..1500).collect();
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        s.spawn(|| while !done.load(SeqCst) { index.read_ahead().unwrap() });
        for reader in 0..4_u64 {
            let (index, done, still, vector) = (&index, &done, &still, &vector);
            s.spawn(move || {
                let mut r = Random(reader);
                while !done.load(SeqCst) {
                    let page = 1000 + r.below(500) as u32;
                    let hit = index.search_vectors("chunks", &vector(page, 1), every(), 1).unwrap().hits[0];
                    assert!(hit.page == page && hit.score > 0.999);
                    assert_eq!(index.search_text(&format!("page{page}"), every(), 9).unwrap().hits.len(), 1);
                    assert_eq!(index.search_text("everywhere", still, 9999).unwrap().hits.len(), 1000);
                    let hits = index.search_vectors("chunks", &vector(r.below(1000) as u32, 1), still, 400).unwrap().hits;
                    assert!(hits.len() == 400 && hits.iter().all(|h| still.contains(h.page)));
                    let page = 500 + r.below(500) as u32;
                    assert_eq!(index.search_text(&format!("page{page}"), every(), 9).unwrap().hits.len(), 1);
                    let only = [page].into_iter().collect();
                    assert_eq!(index.search_vectors("chunks", &vector(page, 1), &only, 9).unwrap().hits.len(), 1);
                    let page = r.below(1000) as u32;
                    for h in index.search_text(&format!("page{page}"), every(), 9).unwrap().hits {
                        assert!(h.page == page && h.number == 0);
                    }
                    for h in index.search_vectors("chunks", &vector(page, 2), every(), 3).unwrap().hits {
                        let (a, b) = (vector(page, 2), vector(h.page, h.text_lsn));
                        let dot = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| f64::from(x * y)).sum::<f64>();
                        assert!((h.score - dot(&a, &b) / (dot(&a, &a) * dot(&b, &b)).sqrt()).abs() < 1e-3, "a hit's score is another version's");
                    }
                }
            });
        }
        let mut r = Random(77);
        for lsn in 2..6000 {
            put(r.below(1000) as u32, lsn);
            if lsn % 50 == 0 {
                index.flush().unwrap();
            }
            if lsn % 130 == 0 {
                index.purge(&[r.below(500) as u32, r.below(500) as u32]).unwrap();
            }
        }
        done.store(true, SeqCst);
    });
    assert!(index.text().whole() && index.column("chunks").unwrap().whole());
}

/// Two vectors under one number, or a page without a version, would stay behind when the page is purged.
#[test]
fn a_put_that_a_purge_could_miss_is_refused() {
    let (temp, mut r) = (Temp::new(), Random(3));
    let index = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
    let (a, b) = (r.vector(DIMS), r.vector(DIMS));
    assert!(index.put_vectors("chunks", 7, 1, &plain(&[(0, &a), (0, &b)])).is_err());
    assert!(index.put_vectors("chunks", 7, 0, &plain(&[(0, &a)])).is_err());
    assert!(index.put_text(7, 1, &[(0, "whale"), (0, "fox")]).is_err());
    assert!(index.put_text(7, 0, &[(0, "whale")]).is_err());
    assert!(index.text().is_empty() && index.search_text("whale", every(), 5).unwrap().hits.is_empty());
    assert!(index.column("chunks").unwrap().is_empty() && index.search_vectors("chunks", &a, every(), 5).unwrap().hits.is_empty());
}

/// A second process would write files from what it read at its start, and bring back a page that the first has purged since.
#[test]
fn only_one_can_have_the_indexes_open() {
    let temp = Temp::new();
    let columns = [("chunks", DIMS)];
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    index.put_text(1, 1, &[(0, "keep")]).unwrap();
    index.put_text(2, 1, &[(0, "secret")]).unwrap();
    index.flush().unwrap();
    for brain in [1, 2] {
        assert_eq!(Indexes::open(&temp.0, of(brain), &[]).err().unwrap().kind(), ErrorKind::ResourceBusy);
    }
    assert!(temp.0.join("vectors-chunks").exists());
    // Someone takes the lock's file for a leftover.
    std::fs::remove_file(temp.0.join("lock")).unwrap();
    assert_eq!(Indexes::open(&temp.0, of(1), &columns).err().unwrap().kind(), ErrorKind::ResourceBusy);
    index.purge(&[2]).unwrap();
    drop(index);
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    assert_eq!(index.text().pages(), [1].into());
    assert!(!holds(&all_bytes(&temp.0), &words::count("secret").1[0].0.to_le_bytes()));
    drop(index);
    // On a network drive another machine's lock shows on the file alone.
    let other = std::fs::File::open(temp.0.join("lock")).unwrap();
    other.lock().unwrap();
    assert_eq!(Indexes::open(&temp.0, of(1), &columns).err().unwrap().kind(), ErrorKind::ResourceBusy);
    // A program that was just started lets go a moment later.
    std::thread::scope(|all| {
        all.spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            drop(other);
        });
        Indexes::open(&temp.0, of(1), &columns).unwrap();
    });
}

/// Someone deletes or moves the index to have it built anew, while the old process still runs.
#[test]
fn an_index_whose_directory_is_gone_writes_nothing_where_it_was() {
    let secret = words::count("secret").1[0].0.to_le_bytes();
    for moved in [false, true] {
        let (temp, aside) = (Temp::new(), Temp::new());
        let old = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
        for (page, text) in [(1, "keep"), (2, "secret")] {
            old.put_text(page, 1, &[(0, text)]).unwrap();
        }
        old.flush().unwrap();
        if moved { std::fs::rename(&temp.0, aside.0.join("old")) } else { std::fs::remove_dir_all(&temp.0) }.unwrap();
        assert!(old.purge(&[1]).is_err());
        let new = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
        new.put_text(1, 1, &[(0, "keep")]).unwrap();
        new.flush().unwrap();
        old.put_text(3, 1, &[(0, "late")]).unwrap();
        assert!(old.purge(&[1]).is_err() && old.flush().is_err());
        assert!(!holds(&all_bytes(&temp.0), &secret));
        drop((old, new));
        assert_eq!(Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap().text().pages(), [1].into());
    }
}

/// Someone names the wrong directory, keeps something of their own in it, or has a link there.
#[test]
fn open_removes_nothing_but_its_own() {
    let columns = [("chunks", DIMS), ("facts", DIMS)];
    let elsewhere = Temp::new();
    std::fs::write(elsewhere.0.join("vectors"), "the only copy").unwrap();
    type Make<'a> = &'a dyn Fn(&std::path::Path);
    let copy = |p: &std::path::Path| {
        std::fs::create_dir(p).unwrap();
        for n in ["head", "slots", "vectors"] {
            std::fs::copy(p.with_file_name("vectors-facts").join(n), p.join(n)).unwrap();
        }
    };
    let foreign: [(&str, Make); 5] = [
        ("vectors-facts.bak", &copy),
        ("vectors-notes", &|p| std::fs::write(p, "mine").unwrap()),
        ("vectors-link", &|p| std::os::unix::fs::symlink(&elsewhere.0, p).unwrap()),
        ("vectors-mine", &|p| (std::fs::create_dir(p).unwrap(), std::fs::write(p.join("notes.txt"), "mine").unwrap()).1),
        ("vectors-mine2", &|p| (std::fs::create_dir(p).unwrap(), std::fs::write(p.join("vectors"), "mine").unwrap()).1),
    ];
    for (name, make) in foreign {
        let temp = Temp::new();
        let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
        index.put_vectors("facts", 1, 1, &plain(&[(0, &[1.0; DIMS])])).unwrap();
        index.flush().unwrap();
        drop(index);
        make(&temp.0.join(name));
        std::fs::write(temp.0.join("text/words-of-mine.txt"), "mine").unwrap();
        std::fs::write(temp.0.join("text/words-000000000000000A"), "mine").unwrap();
        let before = all_bytes(&temp.0).len();
        assert_eq!(Indexes::open(&temp.0, of(1), &columns).err().unwrap().kind(), ErrorKind::InvalidInput, "{name}");
        for bad in [&[("chunks-large", DIMS)][..], &[("chunks", DIMS), ("chunks", 128)]] {
            assert_eq!(Indexes::open(&temp.0, of(1), bad).err().unwrap().kind(), ErrorKind::InvalidInput);
        }
        assert_eq!((all_bytes(&temp.0).len(), all_bytes(&elsewhere.0)), (before, vec![b"the only copy".to_vec()]));

        std::fs::rename(temp.0.join(name), elsewhere.0.join(name)).unwrap();
        let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
        assert!(index.text().whole() && index.column("facts").unwrap().len() == 1);
        assert!(temp.0.join("text/words-of-mine.txt").exists() && temp.0.join("text/words-000000000000000A").exists());
        let _ = std::fs::remove_file(elsewhere.0.join(name)).or_else(|_| std::fs::remove_dir_all(elsewhere.0.join(name)));
    }
}

/// A limit in someone's request must not decide how much memory a search asks for.
#[test]
fn a_huge_count_finds_everything_and_takes_no_memory_for_the_rest() {
    let temp = Temp::new();
    let index = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
    let mut r = Random(1);
    let v = r.vector(DIMS);
    for count in [3_000_000_000, usize::MAX] {
        assert!(index.search_text("whale", every(), count).unwrap().hits.is_empty() || count == usize::MAX);
        for page in 0..700 {
            index.put_text(page, 1, &[(0, "whale")]).unwrap();
            index.put_vectors("chunks", page, 1, &plain(&[(0, &r.vector(DIMS)), (1, &r.vector(DIMS))])).unwrap();
        }
        assert_eq!(index.search_text("whale", every(), count).unwrap().hits.len(), 700);
        assert_eq!(index.search_vectors("chunks", &v, every(), count).unwrap().hits.len(), 1400);
        assert_eq!(index.column("chunks").unwrap().search(&v, None, count).unwrap().len(), 1400);
    }
}

#[test]
fn a_text_that_stays_keeps_its_vector() {
    let temp = Temp::new();
    let columns = [("chunks", DIMS)];
    let origins = ["one", "two", "three", "four"].map(|t| Origin::of("model", t));
    let [one, two, three, four] = origins;
    assert_ne!(one, Origin::of("other model", "one"));
    assert_ne!(Origin::of("ab", "c"), Origin::of("a", "bc"));
    let mut r = Random(9);
    let made: Vec<Vec<f32>> = (0..4).map(|_| r.vector(DIMS)).collect();
    let is = |index: &Indexes, page: u32, lsn: u64, number: u32, of: usize| {
        let hit = index.search_vectors("chunks", &made[of], &[page].into(), 1).unwrap().hits[0];
        assert!((hit.text_lsn, hit.number) == (lsn, number) && hit.score > 0.999, "{hit:?}");
    };
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    assert_eq!(index.take_vectors("chunks", 7, 1, &[(0, one), (1, two)]).unwrap(), [0, 1]);
    index.put_vectors("chunks", 7, 1, &[(0, one, &made[0]), (1, two, &made[1])]).unwrap();
    assert!(index.take_vectors("chunks", 7, 1, &[(0, one), (1, two)]).unwrap().is_empty());
    // A passage comes in between, and one text is there twice. Whether the vectors are on the disk yet makes no difference.
    for (lsn, flushed) in [(2, false), (3, true)] {
        if flushed {
            index.flush().unwrap();
        }
        assert_eq!(index.take_vectors("chunks", 7, lsn, &[(0, one), (1, three), (2, two), (3, one)]).unwrap(), if lsn == 2 { vec![1] } else { vec![] });
        if lsn == 2 {
            assert_eq!(index.column("chunks").unwrap().version(7), Some((2, 3)));
            index.put_vectors("chunks", 7, 2, &[(1, three, &made[2])]).unwrap();
        }
        assert_eq!(index.column("chunks").unwrap().version(7), Some((lsn, 4)));
        is(&index, 7, lsn, 1, 2);
        is(&index, 7, lsn, 2, 1);
    }
    // An older text changes nothing, and another page's vector isn't looked for.
    assert_eq!(index.take_vectors("chunks", 7, 1, &[(0, four)]).unwrap(), [0]);
    assert_eq!(index.take_vectors("chunks", 8, 1, &[(0, one)]).unwrap(), [0]);
    assert_eq!(index.column("chunks").unwrap().version(7), Some((3, 4)));
    index.flush().unwrap();
    drop(index);

    // The store is rebuilt. Page 7 is another page now, so nothing may be found under its number, until it's put.
    let index = Indexes::open(&temp.0, again(2), &columns).unwrap();
    assert!(index.text().pages().is_empty() && index.column("chunks").unwrap().is_empty());
    assert!(index.text().whole() && index.column("chunks").unwrap().whole(), "a rebuild isn't damage");
    assert_eq!(index.take_vectors("chunks", 9, 3, &[(0, two), (1, four), (2, three)]).unwrap(), [1]);
    is(&index, 9, 3, 0, 1);
    is(&index, 9, 3, 2, 2);
    // A purge says nothing about the store before. What it leaves goes with `checked`.
    index.purge(&[9]).unwrap();
    index.checked().unwrap();
    assert_eq!(index.take_vectors("chunks", 9, 4, &[(0, two)]).unwrap(), [0]);
    let turn = gbrain_search::quantize::Rotation::new(DIMS);
    for v in &made {
        let trace: Vec<u8> = turn.unit(v).unwrap()[..16].iter().flat_map(|x| gbrain_search::quantize::to_f16(*x).to_le_bytes()).collect();
        assert!(!holds(&all_bytes(&temp.0), &trace));
    }
    drop(index);
    // Made again once more, and before anybody has looked at the pages somebody asks for another size, or it's another brain.
    let index = Indexes::open(&temp.0, again(2), &columns).unwrap();
    index.put_vectors("chunks", 9, 5, &[(0, three, &made[2])]).unwrap();
    index.flush().unwrap();
    drop(index);
    drop(Indexes::open(&temp.0, again(3), &columns).unwrap());
    let before = all_bytes(&temp.0);
    for (whose, dims) in [(again(3), DIMS * 2), (again(4), DIMS * 2), (of(2), DIMS)] {
        let error = Indexes::open(&temp.0, whose, &[("chunks", dims)]).err().unwrap();
        assert!(error.to_string().contains("None were changed") && all_bytes(&temp.0) == before, "{error}");
    }
    let index = Indexes::open(&temp.0, again(4), &columns).unwrap();
    assert!(index.take_vectors("chunks", 3, 1, &[(0, three)]).unwrap().is_empty());
}

/// The files of the store before can be damaged too. What can't be read is made again, and nothing wrong is taken.
#[test]
fn a_damaged_vector_isnt_taken_over() {
    let columns = [("chunks", DIMS)];
    let mut r = Random(10);
    let made: Vec<Vec<f32>> = (0..40).map(|_| r.vector(DIMS)).collect();
    let origin = |i: usize| Origin::of("model", &i.to_string());
    for name in ["vectors", "slots"] {
        let temp = Temp::new();
        let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
        made.iter().enumerate().for_each(|(i, v)| index.put_vectors("chunks", i as u32, 1, &[(0, origin(i), v)]).unwrap());
        index.flush().unwrap();
        drop(index);
        let file = temp.0.join("vectors-chunks").join(name);
        let mut bytes = std::fs::read(&file).unwrap();
        bytes[100] ^= 1;
        bytes.truncate(bytes.len() - 100);
        std::fs::write(&file, bytes).unwrap();
        let index = Indexes::open(&temp.0, again(2), &columns).unwrap();
        let missing: Vec<usize> = (0..40).filter(|i| !index.take_vectors("chunks", 50 + *i as u32, 1, &[(0, origin(*i))]).unwrap().is_empty()).collect();
        assert!((2..=4).contains(&missing.len()), "{name}: {missing:?}");
        for i in (0..40).filter(|i| !missing.contains(i)) {
            let hit = index.search_vectors("chunks", &made[i], every(), 1).unwrap().hits[0];
            assert!(hit.page == 50 + i as u32 && hit.score > 0.999);
        }
    }
}

/// Nobody but the index has the embeddings, and making them again costs money. So what doesn't fit is refused, and every file stays as it was.
#[test]
fn an_open_that_does_not_fit_leaves_every_embedding() {
    let temp = Temp::new();
    let columns = [("chunks", DIMS), ("facts", DIMS)];
    let v = Random(1).vector(DIMS);
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    for column in ["chunks", "facts"] {
        index.put_vectors(column, 1, 1, &plain(&[(0, &v)])).unwrap();
    }
    index.flush().unwrap();
    drop(index);
    let head = temp.0.join("vectors-chunks/head");
    let good = std::fs::read(&head).unwrap();
    let files = || ["chunks/head", "chunks/slots", "chunks/vectors", "facts/head", "facts/slots", "facts/vectors"].map(|f| std::fs::read(temp.0.join(format!("vectors-{f}"))).ok());
    let refused = |brain: u128, columns: &[(&str, usize)], why: &str| {
        let before = files();
        let error = Indexes::open(&temp.0, of(brain), columns).err();
        assert_eq!(files(), before, "{why}");
        let error = error.unwrap_or_else(|| panic!("opened: {why}")).to_string();
        assert!(error.contains(why), "{error}");
    };
    refused(1, &columns[..1], "vectors-facts isn't one of the columns named");
    refused(1, &[], "isn't one of the columns named");
    refused(2, &columns, "another brain");
    refused(1, &[("chunks", 128), ("facts", DIMS)], "64 dimensions");
    let bad: Vec<Vec<u8>> = (0..good.len() * 8).map(|bit| {
        let mut bad = good.clone();
        bad[bit / 8] ^= 1 << (bit % 8);
        bad
    }).chain([vec![], good[..20].to_vec()]).collect();
    for bad in bad {
        std::fs::write(&head, &bad).unwrap();
        refused(1, &columns, "`head` can't be read");
    }
    std::fs::remove_file(&head).unwrap();
    refused(1, &columns, "`head` can't be read");
    std::fs::write(&head, &good).unwrap();
    let index = Indexes::open(&temp.0, of(1), &columns).unwrap();
    assert_eq!(index.search_vectors("chunks", &v, every(), 5).unwrap().hits.len(), 1);
}

/// Without `slots` nobody knows whose the vectors are, until the file is put back.
#[test]
fn a_lost_slots_file_leaves_every_embedding() {
    let temp = Temp::new();
    let v = Random(1).vector(DIMS);
    let open = || Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]);
    let index = open().unwrap();
    index.put_vectors("chunks", 1, 1, &plain(&[(0, &v)])).unwrap();
    index.flush().unwrap();
    drop(index);
    let (slots, vectors) = (temp.0.join("vectors-chunks/slots"), temp.0.join("vectors-chunks/vectors"));
    let (good, before) = (std::fs::read(&slots).unwrap(), std::fs::read(&vectors).unwrap());
    for left in [Some(b""), None] {
        std::fs::remove_file(&slots).unwrap();
        left.iter().for_each(|l| std::fs::write(&slots, l).unwrap());
        let error = open().and_then(|index| index.flush()).err();
        assert_eq!(std::fs::read(&vectors).unwrap(), before);
        assert!(error.unwrap().to_string().contains("`slots` is missing or empty"));
        assert_eq!(std::fs::read(&slots).ok(), left.map(|l| l.to_vec()));
        std::fs::write(&slots, &good).unwrap();
    }
    assert_eq!(open().unwrap().search_vectors("chunks", &v, every(), 5).unwrap().hits.len(), 1);
}

/// Another embedding model can still be chosen for a column that never held anything, however often it was opened and flushed.
#[test]
fn an_empty_column_can_change_its_dimensions() {
    let temp = Temp::new();
    for dims in [64, 64, 128, 128, 64] {
        let index = Indexes::open(&temp.0, of(1), &[("chunks", dims)]).unwrap();
        index.flush().unwrap();
        index.purge(&[1]).unwrap();
    }
}
