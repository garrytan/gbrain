mod common;

use common::{Random, Temp, all_bytes, holds};
use gbrain_search::files::Dir;
use gbrain_search::quantize::{Rotation, dot, to_f16};
use gbrain_search::vectors::{Effort, Vectors};
use gbrain_search::{Hit, Pages};
use std::collections::BTreeMap;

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
fn matches_a_full_scan_through_edits_purges_splits_and_restarts() {
    let (temp, mut r) = (Temp::new(), Random(3));
    let dir = Dir::open(&temp.0, None).unwrap();
    let topics: Vec<_> = (0..200).map(|_| r.vector(DIMS)).collect();
    let (mut index, mut model) = (Vectors::open(&dir, 1, DIMS).unwrap(), Model::new());
    let (mut found, mut truth) = (0, 0);
    for lsn in 1..12_000 {
        let page = r.below(5000) as u32;
        let items: Vec<_> = (0..r.below(4) as u32).map(|n| (n, near(&mut r, &topics))).collect();
        index.put(page, lsn, &items.iter().map(|(n, v)| (*n, v.as_slice())).collect::<Vec<_>>()).unwrap();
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
    let (groups, largest) = index.groups();
    assert!(groups > 4 && largest <= 1024, "{groups} groups, largest {largest}");
    assert!(found * 100 >= truth * 99, "found {found} of {truth}");
}

#[test]
fn a_low_effort_still_finds_nine_in_ten_among_many_groups() {
    let (temp, mut r) = (Temp::new(), Random(8));
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let topics: Vec<_> = (0..400).map(|_| r.vector(DIMS)).collect();
    let mut model = Model::new();
    for page in 0..30_000 {
        let v = near(&mut r, &topics);
        index.put(page, 1, &[(0, &v)]).unwrap();
        model.insert(page, (1, vec![(0, v)]));
        if page % 5000 == 4999 {
            index.flush().unwrap();
        }
    }
    let (mut hit, tenth) = (0, 0..100);
    for _ in tenth {
        let q = near(&mut r, &topics);
        let truth: Vec<u32> = scan(&model, &q, None, 10).iter().map(|h| h.page).collect();
        hit += index.search_with(&q, None, 10, Effort { groups: 8, vectors: 80 }).unwrap().iter().filter(|h| truth.contains(&h.page)).count();
    }
    assert!(index.groups().0 > 30 && hit >= 900, "{} groups, {hit} of 1000", index.groups().0);
}

#[test]
fn identical_vectors_split_and_stay_findable() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let v = Random(1).vector(DIMS);
    for page in 0..3000 {
        index.put(page, 1, &[(0, &v)]).unwrap();
    }
    index.flush().unwrap();
    assert!(index.groups().1 <= 1024);
    let only: Pages = [2999].into_iter().collect();
    assert_eq!(index.search(&v, Some(&only), 5).unwrap().len(), 1);
    assert_eq!(index.search(&v, None, 50).unwrap().len(), 50);
}

/// One page's vector at another page's old place, an edit that fits where the old one was, and a chunk that came back.
#[test]
fn a_replaced_vector_never_comes_back() {
    let (temp, mut r) = (Temp::new(), Random(5));
    let dir = Dir::open(&temp.0, None).unwrap();
    let (old, new) = (r.vector(DIMS), r.vector(DIMS));
    for order in 0..2 {
        let index = Vectors::open(&dir, 10 + order, DIMS).unwrap();
        index.put(1, 1, &[(0, &old), (1, &old)]).unwrap();
        index.flush().unwrap();
        index.put(1, 2, &[(0, &new)]).unwrap();
        index.put(1, 1, &[(1, &old)]).unwrap();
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
        index.put(page, 1, &[(0, &v)]).unwrap();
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
        index.put(page as u32, 1, &[(0, v)]).unwrap();
    }
    index.flush().unwrap();
    drop(index);
    let entry = 32 + 8 + 4;
    for (name, bytes) in [("centres", 40), ("slots", 8 * entry), ("vectors", 8 * 128)] {
        let path = temp.0.join(name);
        let good: Vec<(std::path::PathBuf, Vec<u8>)> = ["centres", "slots", "vectors"].map(|n| (temp.0.join(n), std::fs::read(temp.0.join(n)).unwrap())).into();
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
    assert!(other.is_empty() && !other.whole());
}

#[test]
fn bad_vectors_are_refused_and_change_nothing() {
    let temp = Temp::new();
    let index = Vectors::open(&Dir::open(&temp.0, None).unwrap(), 1, DIMS).unwrap();
    let v = Random(1).vector(DIMS);
    index.put(1, 1, &[(0, &v)]).unwrap();
    for bad in [&v[1..], &[0.0; DIMS][..], &[f32::NAN; DIMS][..]] {
        assert!(index.put(1, 2, &[(0, &v), (1, bad)]).is_err());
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
        index.put(page as u32, 9, &[(0, v), (1, &all[0])]).unwrap();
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
