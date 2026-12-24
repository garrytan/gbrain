mod common;

use common::{Random, Temp, all_bytes, holds, plain};
use gbrain_search::files::Dir;
use gbrain_search::quantize::{Rotation, dot, to_f16};
use gbrain_search::vectors::Vectors;
use gbrain_search::{Hit, Pages};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

const DIMS: usize = 96;
type Model = BTreeMap<u32, (u64, Vec<(u32, Vec<f32>)>)>;

fn unit(v: &[f32]) -> Vec<f32> {
    let length = dot(v, v).sqrt();
    v.iter().map(|x| x / length).collect()
}

fn scan(model: &Model, query: &[f32], within: Option<&Pages>, count: usize) -> Vec<Hit> {
    let query = unit(query);
    let mut hits: Vec<Hit> = model
        .iter()
        .filter(|(p, _)| within.is_none_or(|w| w.contains(**p)))
        .flat_map(|(p, (lsn, items))| items.iter().map(|(n, v)| Hit { page: *p, text_lsn: *lsn, number: *n, score: f64::from(dot(&query, &unit(v))) }).collect::<Vec<_>>())
        .collect();
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    hits.truncate(count);
    hits
}

/// Every hit is current and has the right score. Returns how many of the true nearest were found, and how many there were.
fn check(index: &Vectors, model: &Model, query: &[f32], within: Option<&Pages>, count: usize) -> (usize, usize) {
    let (found, truth) = (index.search(query, within, count).unwrap(), scan(model, query, within, count));
    assert_eq!(found.len(), truth.len());
    let query = unit(query);
    for h in &found {
        let (lsn, items) = &model[&h.page];
        let v = &items.iter().find(|i| i.0 == h.number).unwrap().1;
        assert!(within.is_none_or(|w| w.contains(h.page)) && h.text_lsn == *lsn);
        assert!((h.score - f64::from(dot(&query, &unit(v)))).abs() < 1e-3);
    }
    assert!(found.windows(2).all(|w| w[0].score >= w[1].score));
    let floor = truth.last().map_or(0.0, |h| h.score) - 1e-3;
    (found.iter().filter(|h| h.score >= floor).count(), truth.len())
}

/// Vectors around a few hundred directions, as embeddings are.
fn near(r: &mut Random, topics: &[Vec<f32>]) -> Vec<f32> {
    let (topic, noise) = (r.below(topics.len()), r.vector(DIMS));
    topics[topic].iter().zip(noise).map(|(t, n)| t + 0.7 * n).collect()
}

#[test]
fn matches_a_full_scan_through_edits_purges_and_restarts() {
    let (temp, mut r) = (Temp::new(), Random(3));
    let dir = Dir::open(&temp.0, None).unwrap();
    let topics: Vec<_> = (0..200).map(|_| r.vector(DIMS)).collect();
    let (mut index, mut model) = (Vectors::open(&dir, 1, DIMS).unwrap(), Model::new());
    let (mut found, mut truth) = (0, 0);
    for lsn in 1..12_000 {
        let page = r.below(5000) as u32;
        let items: Vec<_> = (0..r.below(4) as u32).map(|n| (n, near(&mut r, &topics))).collect();
        index.put(page, lsn, &plain(&items.iter().map(|(n, v)| (*n, v.as_slice())).collect::<Vec<_>>())).unwrap();
        model.insert(page, (lsn, items));
        match lsn % 400 {
            100 => index.flush().unwrap(),
            200 => {
                let pages: Vec<u32> = (0..20).map(|_| r.below(5000) as u32).collect();
                index.purge(&pages).unwrap();
                pages.iter().for_each(|p| drop(model.remove(p)));
            }
            300 if lsn % 1200 == 300 => {
                index.flush().unwrap();
                drop(index);
                index = Vectors::open(&dir, 1, DIMS).unwrap();
                assert!(index.whole());
            }
            0 => {
                let half: Pages = (0..5000).filter(|_| r.below(2) == 0).collect();
                let few: Pages = (0..5000).filter(|_| r.below(100) == 0).collect();
                for within in [None, Some(&half), Some(&few)] {
                    let (f, t) = check(&index, &model, &near(&mut r, &topics), within, 10);
                    (found, truth) = (found + f, truth + t);
                }
            }
            _ => {}
        }
    }
    model.retain(|_, (_, items)| !items.is_empty());
    assert_eq!(index.pages(), model.keys().copied().collect());
    assert!(model.iter().all(|(p, (lsn, items))| index.version(*p) == Some((*lsn, items.len()))));
    assert_eq!(index.len(), model.values().map(|m| m.1.len()).sum::<usize>());
    assert!(found * 100 >= truth * 99, "found {found} of {truth}");
}

/// More vectors than the first step passes on, and more dimensions than it looks at.
#[test]
fn finds_the_nearest_of_many() {
    let (temp, mut r) = (Temp::new(), Random(8));
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, 512).unwrap();
    let topics: Vec<_> = (0..400).map(|_| r.vector(512)).collect();
    let mut near = || {
        let (topic, noise) = (r.below(topics.len()), r.vector(512));
        unit(&topics[topic].iter().zip(noise).map(|(t, n)| t + 1.5 * n).collect::<Vec<_>>())
    };
    let all: Vec<_> = (0..40_000).map(|_| near()).collect();
    for (page, v) in all.iter().enumerate() {
        index.put(page as u32, 1, &plain(&[(0, v)])).unwrap();
    }
    let mut found = 0;
    for _ in 0..50 {
        let q = near();
        let mut truth: Vec<(f32, u32)> = all.iter().zip(0..).map(|(v, page)| (dot(&q, v), page)).collect();
        truth.sort_by(|a, b| b.0.total_cmp(&a.0));
        found += index.search(&q, None, 10).unwrap().iter().filter(|h| truth[..10].iter().any(|t| t.1 == h.page)).count();
    }
    assert!(found >= 490, "found {found} of 500");
}

#[test]
fn equal_vectors_come_in_page_order() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let v = Random(1).vector(DIMS);
    for page in (0..3000).rev() {
        index.put(page, 1, &plain(&[(1, &v), (0, &v)])).unwrap();
    }
    let found = |within: Option<&Pages>, count| index.search(&v, within, count).unwrap().iter().map(|h| (h.page, h.number)).collect::<Vec<_>>();
    assert_eq!(found(None, 500), (0..250).flat_map(|p| [(p, 0), (p, 1)]).collect::<Vec<_>>());
    assert_eq!(found(Some(&[2999, 2000].into_iter().collect()), 3), [(2000, 0), (2000, 1), (2999, 0)]);
}

/// One page's vector at another page's old place, an edit that fits where the old one was, and a chunk that came back.
#[test]
fn a_replaced_vector_never_comes_back() {
    let (temp, mut r) = (Temp::new(), Random(5));
    let dir = Dir::open(&temp.0, None).unwrap();
    let (old, new) = (r.vector(DIMS), r.vector(DIMS));
    for order in 0..2 {
        let index = Vectors::open(&dir, 10 + order, DIMS).unwrap();
        index.put(1, 1, &plain(&[(0, &old), (1, &old)])).unwrap();
        index.flush().unwrap();
        index.put(1, 2, &plain(&[(0, &new)])).unwrap();
        index.put(1, 1, &plain(&[(1, &old)])).unwrap();
        if order == 0 {
            index.flush().unwrap();
        }
        assert!(index.search(&old, None, 9).unwrap().iter().all(|h| h.score < 0.9 && h.text_lsn == 2 && h.number == 0));
        index.flush().unwrap();
        drop(index);
        let index = Vectors::open(&dir, 10 + order, DIMS).unwrap();
        assert_eq!((index.version(1), index.len(), index.whole()), (Some((2, 1)), 1, true));
        assert!(index.search(&old, None, 9).unwrap()[0].score < 0.9);
    }
}

#[test]
fn a_purge_leaves_no_vector_bytes() {
    let (temp, mut r) = (Temp::new(), Random(6));
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let turn = Rotation::new(DIMS);
    let mut stored = Vec::new();
    for page in 0..2000 {
        let v = r.vector(DIMS);
        stored.push(turn.unit(&v).unwrap().iter().flat_map(|x| to_f16(*x).to_le_bytes()).collect::<Vec<u8>>());
        index.put(page, 1, &plain(&[(0, &v)])).unwrap();
        if page == 1500 {
            index.flush().unwrap();
        }
    }
    let gone: Vec<u32> = (0..2000).step_by(97).collect();
    let files = all_bytes(&temp.0);
    assert!(gone.iter().all(|p| holds(&files, &stored[*p as usize][..64])));
    index.purge(&gone).unwrap();
    let files = all_bytes(&temp.0);
    assert!(gone.iter().all(|p| !holds(&files, &stored[*p as usize][..64])));
    assert!(holds(&files, &stored[1]));
    index.purge(&(0..2000).collect::<Vec<_>>()).unwrap();
    assert!(all_bytes(&temp.0).iter().all(|f| f.iter().skip(64).all(|b| *b == 0)), "something was left");
}

#[test]
fn every_damaged_byte_is_noticed_and_never_changes_an_answer() {
    let (temp, mut r) = (Temp::new(), Random(7));
    let dir = Dir::open(&temp.0, None).unwrap();
    let index = Vectors::open(&dir, 1, 64).unwrap();
    let all: Vec<_> = (0..8).map(|_| r.vector(64)).collect();
    for (page, v) in all.iter().enumerate() {
        index.put(page as u32, 1, &plain(&[(0, v)])).unwrap();
    }
    index.flush().unwrap();
    drop(index);
    let entry = 32 + 8 + 4;
    for (name, bytes) in [("head", 32), ("slots", 8 * entry), ("vectors", 8 * 128)] {
        let path = temp.0.join(name);
        let good: Vec<(std::path::PathBuf, Vec<u8>)> = ["head", "slots", "vectors"].map(|n| (temp.0.join(n), std::fs::read(temp.0.join(n)).unwrap())).into();
        for at in 0..bytes {
            let mut bad = std::fs::read(&path).unwrap();
            if at >= bad.len() {
                break;
            }
            bad[at] ^= 1;
            std::fs::write(&path, bad).unwrap();
            let index = Vectors::open(&dir, 1, 64).unwrap();
            for (page, v) in all.iter().enumerate() {
                for h in index.search(v, None, 3).unwrap() {
                    assert!((h.score - f64::from(dot(&unit(&all[h.page as usize]), &unit(v)))).abs() < 1e-3, "{name} byte {at}, page {page}");
                }
            }
            assert!(!index.whole(), "{name} byte {at}");
            drop(index);
            good.iter().for_each(|(p, b)| std::fs::write(p, b).unwrap());
        }
    }
    assert!(Vectors::open(&dir, 1, 64).unwrap().whole());
    let other = Vectors::open(&dir, 2, 64).unwrap();
    assert!(other.is_empty() && other.whole());
}

#[test]
fn bad_vectors_are_refused_and_change_nothing() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let v = Random(1).vector(DIMS);
    index.put(1, 1, &plain(&[(0, &v)])).unwrap();
    for bad in [&v[1..], &[0.0; DIMS][..], &[f32::NAN; DIMS][..]] {
        assert!(index.put(1, 2, &plain(&[(0, &v), (1, bad)])).is_err());
        assert!(index.search(bad, None, 1).is_err());
    }
    assert_eq!((index.version(1), index.search(&v, None, 5).unwrap().len()), (Some((1, 1)), 1));
}

#[test]
fn large_embeddings_use_whole_sectors() {
    let (temp, mut r) = (Temp::new(), Random(4));
    let dir = Dir::open(&temp.0, None).unwrap();
    let all: Vec<_> = (0..40).map(|_| r.vector(2560)).collect();
    let index = Vectors::open(&dir, 1, 2560).unwrap();
    for (page, v) in all.iter().enumerate() {
        index.put(page as u32, 9, &plain(&[(0, v), (1, &all[0])])).unwrap();
    }
    index.flush().unwrap();
    drop(index);
    let index = Vectors::open(&dir, 1, 2560).unwrap();
    assert!(index.whole());
    for (page, v) in all.iter().enumerate().skip(1) {
        let hit = index.search(v, None, 1).unwrap()[0];
        assert_eq!((hit.page, hit.number, hit.text_lsn), (page as u32, 0, 9));
    }
}

/// A vector with this cosine to `at(1.0)`.
fn at(cosine: f32) -> Vec<f32> {
    let mut v = vec![0.0; DIMS];
    (v[0], v[1]) = (cosine, (1.0 - cosine * cosine).sqrt());
    v
}

/// The caller's page 1 is far nearer than its others the whole time, through every edit. Hidden pages take the slots it gives up, with
/// vectors that are farther than anything of the caller's.
#[test]
fn a_hidden_page_in_a_freed_slot_never_stands_in_for_the_callers_own() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    index.put(1, 1, &plain(&[(0, &at(0.8))])).unwrap();
    index.put(2, 1, &plain(&[(0, &at(-0.5))])).unwrap();
    let within: Pages = [1, 2].into();
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                while !done.load(SeqCst) {
                    assert_eq!(index.search(&at(1.0), Some(&within), 1).unwrap()[0].page, 1);
                }
            });
        }
        for lsn in 2..6000 {
            index.put(1, lsn, &plain(&[(0, &at(if lsn % 2 == 0 { 0.9 } else { 0.8 }))])).unwrap();
            index.flush().unwrap();
            index.put(100, lsn, &plain(&[(0, &at(-1.0))])).unwrap();
            index.purge(&[100]).unwrap();
        }
        done.store(true, SeqCst);
    });
    assert!(index.whole());
}

/// The caller's nearest page moves between the first block and the last while searches run, and more hidden pages are put after it than a
/// search remembers.
#[test]
fn many_hidden_puts_never_make_a_search_miss_an_edited_page() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let (near, far) = (at(1.0), at(0.0));
    let last = 40_000;
    (0..last).for_each(|p| index.put(p, 1, &plain(&[(0, &far)])).unwrap());
    index.put(last, 1, &plain(&[(0, &near)])).unwrap();
    index.flush().unwrap();
    index.purge(&[0]).unwrap();
    let within: Pages = (1..=last).collect();
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                while !done.load(SeqCst) {
                    assert_eq!(index.search(&near, Some(&within), 1).unwrap()[0].page, last);
                }
            });
        }
        for lsn in 2..150 {
            index.put(last, lsn, &plain(&[(0, &near)])).unwrap();
            (0..4200).for_each(|p| index.put(100_000 + p, lsn, &plain(&[])).unwrap());
            index.flush().unwrap();
        }
        done.store(true, SeqCst);
    });
}

/// Each edit moves the nearest vector to the page's other item. A search never takes one item from the old version and one from the new.
#[test]
fn a_search_never_mixes_two_versions_of_a_page() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    (10..40).for_each(|p| index.put(p, 1, &plain(&[(0, &at(0.5))])).unwrap());
    let put = |lsn: u64| {
        let near = (lsn % 100) as usize;
        let items: Vec<_> = (0..100).map(|i| at(if i == near { 1.0 } else { 0.6 })).collect();
        index.put(1, lsn, &plain(&items.iter().enumerate().map(|(i, v)| (i as u32, &v[..])).collect::<Vec<_>>())).unwrap();
    };
    put(1);
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                while !done.load(SeqCst) {
                    let hits = index.search(&at(1.0), None, 100).unwrap();
                    assert!(hits.iter().all(|h| h.page == 1 && h.text_lsn == hits[0].text_lsn), "{hits:?}");
                    assert!(hits.len() == 100 && hits[0].score > 0.99 && hits[1].score < 0.7, "{hits:?}");
                }
            });
        }
        for lsn in 2..20_000 {
            put(lsn);
        }
        done.store(true, SeqCst);
    });
}

/// New vectors for the same text come with the same `text_lsn`. An item takes the slot that another item of its page had, also after a purge
/// and with a hidden page in between. A search never finds an item twice, nor one of its earlier vectors beside the new one, nor only a part of the page.
#[test]
fn a_search_never_finds_an_item_twice_when_only_vectors_change() {
    for purge in [false, true] {
        let temp = Temp::new();
        let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
        index.put(2, 1, &plain(&[(0, &at(0.8))])).unwrap();
        let first = || index.put(1, 1, &plain(&[(0, &at(1.0)), (1, &at(0.6))])).unwrap();
        first();
        index.flush().unwrap();
        let within: Pages = [1, 2].into();
        let done = AtomicBool::new(false);
        std::thread::scope(|s| {
            for _ in 0..3 {
                s.spawn(|| {
                    while !done.load(SeqCst) {
                        let hits = index.search(&at(1.0), Some(&within), 10).unwrap();
                        let mut items: Vec<_> = hits.iter().map(|h| (h.page, h.number)).collect();
                        items.sort_unstable();
                        items.dedup();
                        assert_eq!(items.len(), hits.len(), "{hits:?}");
                        assert!(items.len() == 3 || purge && items == [(2, 0)], "{hits:?}");
                    }
                });
            }
            for _ in 0..6000 {
                if purge {
                    index.purge(&[1]).unwrap();
                    index.put(99, 1, &plain(&[(0, &at(0.0))])).unwrap();
                    index.put(1, 1, &plain(&[(0, &at(0.4)), (1, &at(0.6))])).unwrap();
                    index.purge(&[1, 99]).unwrap();
                } else {
                    for (number, cosine) in [(0, 0.95), (1, 0.65), (0, 0.4)] {
                        index.put(1, 1, &plain(&[(number, &at(cosine))])).unwrap();
                        index.flush().unwrap();
                    }
                }
                first();
                index.flush().unwrap();
            }
            done.store(true, SeqCst);
        });
    }
}
