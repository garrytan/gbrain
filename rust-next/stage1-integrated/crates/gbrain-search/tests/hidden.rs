mod common;

use common::{Random, Temp, plain, of};
use gbrain_search::{Found, Indexes, Pages};

const DIMS: usize = 128;

fn text(r: &mut Random, words: usize) -> String {
    (0..words).map(|_| format!("w{} ", 1 << r.below(11) | r.below(3))).collect()
}

/// Many vectors are equal, so that the best ones, and the last ones that each step of a search passes on, are often tied.
fn vector(r: &mut Random) -> Vec<f32> {
    let topic = r.below(300) as u64;
    let same = r.below(3) == 0;
    let noise = if same { vec![0.0; DIMS] } else { r.vector(DIMS) };
    Random(topic).vector(DIMS).iter().zip(noise).map(|(t, n)| t + 0.5 * n).collect()
}

/// Pages of the caller's own: every second page number, with text if `words` says how much.
fn pages(count: u32, words: usize) -> Vec<Own> {
    let mut r = Random(1);
    (0..count).map(|i| (i * 2, text(&mut r, words), vector(&mut r))).collect()
}

type Own = (u32, String, Vec<f32>);

fn put(index: &Indexes, page: u32, lsn: u64, words: &str, vector: &[f32]) {
    if !words.is_empty() {
        index.put_text(page, lsn, &[(0, words)]).unwrap();
    }
    index.put_vectors("chunks", page, lsn, &plain(&[(0, vector)])).unwrap();
}

/// What callers find who may read all of `own`, or as many as `sizes` says. `mode` 0 has only those pages. 1 and 2 have others between
/// them, added, edited and purged, and earlier versions of the caller's own pages.
fn found(own: &[Own], sizes: &[usize], mode: u64) -> Vec<Found> {
    let (temp, mut r) = (Temp::new(), Random(50 + mode));
    let mut index = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
    let mut order: Vec<usize> = (0..own.len()).collect();
    if mode > 0 {
        (0..order.len()).for_each(|i| order.swap(i, r.below(own.len())));
    }
    for (done, i) in order.into_iter().enumerate() {
        let (page, words, v) = &own[i];
        if mode > 0 {
            if r.below(4) == 0 {
                put(&index, *page, 1, &text(&mut r, words.len().min(9)), &vector(&mut r));
            }
            for lsn in 1..=r.below(3) as u64 {
                let near = if r.below(2) == 0 { v.clone() } else { vector(&mut r) };
                let more = if words.is_empty() { String::new() } else { text(&mut r, 20) + &"w1 w64 ".repeat(r.below(9)) };
                put(&index, page + 1, lsn, &more, &near);
            }
            if done % (own.len() / 6 + 1777 * mode as usize) == 0 {
                index.flush().unwrap();
                index.purge(&(0..300).map(|_| r.below(own.len()) as u32 * 2 + 1).collect::<Vec<_>>()).unwrap();
            }
        }
        put(&index, *page, 2, words, v);
    }
    if mode == 2 {
        index.flush().unwrap();
        drop(index);
        index = Indexes::open(&temp.0, of(1), &[("chunks", DIMS)]).unwrap();
    }
    index.checked().unwrap();

    let mut found = Vec::new();
    let mut r = Random(2);
    for size in sizes {
        let within: Pages = own.iter().step_by(own.len() / size).take(*size).map(|o| o.0).collect();
        for _ in 0..SEARCHES / sizes.len() {
            let (query, words) = (vector(&mut r), text(&mut r, 3));
            for count in [10, 100] {
                found.push(index.search_vectors("chunks", &query, &within, count).unwrap());
                if !own[0].1.is_empty() {
                    found.push(index.search_text(&words, &within, count).unwrap());
                }
            }
        }
    }
    found
}

const SEARCHES: usize = 72;

/// Pages a caller may not read change nothing in what it finds: not the hits, their order, their scores, or whether they are complete.
fn check(own: &[Own], sizes: &[usize]) {
    let alone = found(own, sizes, 0);
    assert!(alone.iter().all(|f| f.complete && !f.hits.is_empty()));
    let tied = alone.iter().filter(|f| f.hits.windows(2).any(|h| h[0].score == h[1].score)).count();
    assert!(tied > alone.len() / 2);
    for mode in [1, 2] {
        let with = found(own, sizes, mode);
        let differ: Vec<usize> = (0..alone.len()).filter(|i| alone[*i] != with[*i]).collect();
        assert!(differ.is_empty(), "with hidden pages {mode}, {} of {} searches differ: {differ:?}", differ.len(), alone.len());
    }
}

/// On both sides of every number of pages where a search changes how it works, and of the number of vectors that its first step passes on.
#[test]
fn hidden_pages_change_nothing() {
    check(&pages(24_000, 9), &[299, 300, 301, 999, 1000, 1001, 2047, 2048, 2049, 19_999, 20_001, 24_000]);
}

#[test]
fn hidden_pages_change_nothing_among_300_000_vectors() {
    check(&pages(300_000, 0), &[30_000, 300_000]);
}
