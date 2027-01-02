mod common;

use common::{Random, Temp};
use gbrain_search::files::Dir;
use gbrain_search::keywords::Keywords;
use gbrain_search::{Hit, Pages, words};
use std::collections::BTreeMap;

type Model = BTreeMap<u32, (u64, Vec<(u32, String)>)>;

/// The same formula over every current chunk, one after another.
fn scan(model: &Model, query: &str, within: Option<&Pages>, count: usize) -> Vec<Hit> {
    let words = words::count(query).1;
    let chunks: Vec<_> = model.iter().flat_map(|(p, (lsn, c))| c.iter().map(move |(n, t)| (*p, *lsn, *n, (words::count(t).0.max(1), words::count(t).1)))).collect();
    let inside = |p: u32| within.is_none_or(|w| w.contains(p));
    let own: Vec<f64> = chunks.iter().filter(|c| inside(c.0)).map(|c| f64::from(c.3.0)).collect();
    let (own, average) = (own.len() as f64, if own.is_empty() { 1.0 } else { own.iter().sum::<f64>() / own.len() as f64 });
    let often = |c: &(u32, Vec<(u64, u32)>), h: u64| c.1.iter().find(|w| w.0 == h).map(|w| f64::from(w.1));
    let weights: Vec<f64> = words
        .iter()
        .map(|(h, times)| {
            let holding = chunks.iter().filter(|c| inside(c.0) && often(&c.3, *h).is_some()).count() as f64;
            f64::from(*times) * ((own - holding + 0.5) / (holding + 0.5) + 1.0).ln()
        })
        .collect();
    let mut hits = Vec::new();
    for (page, text_lsn, number, c) in chunks.iter().filter(|c| inside(c.0)) {
        let share = words.iter().zip(&weights).filter(|((h, _), _)| often(c, *h).is_some()).map(|(_, w)| w).sum::<f64>() / weights.iter().sum::<f64>();
        let parts: Vec<f64> = words
            .iter()
            .zip(&weights)
            .filter_map(|((h, _), w)| often(c, *h).map(|n| w * (n * 2.2 / (n + 1.2 * (1.0 - 0.45 + 0.45 * (f64::from(c.0) / average))) + 0.5)))
            .collect();
        if !parts.is_empty() {
            hits.push(Hit { page: *page, text_lsn: *text_lsn, number: *number, score: parts.iter().fold(0.0, |a, b| a + b) * share, share });
        }
    }
    hits.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.page.cmp(&b.page)).then(a.number.cmp(&b.number)));
    hits.truncate(count);
    hits
}

fn text(r: &mut Random, words: usize) -> String {
    // Low word numbers are common, high ones rare.
    let n = 1 + r.below(words);
    (0..n).map(|_| format!("w{}", (1 << r.below(11)) + r.below(8))).collect::<Vec<_>>().join(" ")
}

#[test]
fn matches_a_full_scan_through_edits_purges_joins_and_restarts() {
    for seed in 0..6 {
        let (temp, mut r) = (Temp::new(), Random(seed));
        let dir = Dir::open(&temp.0, None).unwrap();
        let most = [8 << 10, 64 << 10, 16 << 20][seed as usize % 3];
        let (mut index, mut model) = (Keywords::with_most(&dir, 1, most).unwrap(), Model::new());
        let mut lsn = 0;
        for step in 0..900 {
            match r.below(40) {
                0..30 => {
                    let page = r.below(400) as u32;
                    lsn += 1;
                    let longest = if step % 90 == 0 { 3000 } else { 40 };
                    let chunks: Vec<(u32, String)> = (0..r.below(4) as u32).map(|n| (n, text(&mut r, longest))).collect();
                    index.put(page, lsn, &chunks.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>()).unwrap();
                    model.insert(page, (lsn, chunks));
                }
                30..35 => index.flush().unwrap(),
                35 => {
                    index.flush().unwrap();
                    drop(index);
                    index = Keywords::with_most(&dir, 1, most).unwrap();
                    assert!(index.whole());
                }
                36..38 => {
                    let pages = [r.below(400) as u32, r.below(400) as u32];
                    index.purge(&pages).unwrap();
                    pages.iter().for_each(|p| drop(model.remove(p)));
                }
                _ => {
                    let within: Pages = (0..400).filter(|_| r.below(3) == 0).collect();
                    let few: Pages = (0..400).filter(|_| r.below(80) == 0).collect();
                    for words in ["w1 w2 w3", "w1024", "w600 w5", "w64 w9999", "the"] {
                        let all = words::count(words).1;
                        let has = |c: &[(u32, String)], h: u64| c.iter().any(|(_, t)| words::count(t).1.iter().any(|w| w.0 == h));
                        let on = |p: u32| words == "the" || model.get(&p).is_some_and(|(_, c)| all.iter().all(|(h, _)| has(c, *h)));
                        assert_eq!(index.with_all(words, &within).unwrap(), within.iter().filter(|p| on(*p)).collect(), "seed {seed}, step {step}, {words}");
                    }
                    let queries = ["w1 w2 w3", "w1024", "w5 w600 w1030 w1030", "w64 w65 w9999", "nothing"];
                    for w in [None, Some(&within), Some(&few)] {
                        for count in [1, 10, 1000] {
                            let each: Vec<_> = queries.iter().map(|q| scan(&model, q, w, count)).collect();
                            assert_eq!(index.search_each(&queries, w, count).unwrap(), each, "seed {seed}, step {step}");
                        }
                    }
                    for query in queries {
                        for w in [None, Some(&within), Some(&few)] {
                            for count in [1, 10, 1000] {
                                assert_eq!(index.search(query, w, count).unwrap(), scan(&model, query, w, count), "seed {seed}, step {step}, {query}");
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(index.pages(), model.keys().copied().collect());
        assert!(model.iter().all(|(p, (lsn, c))| index.version(*p) == Some((*lsn, c.len()))));
        assert!(index.files().iter().all(|b| *b < most * 2), "{:?}", index.files());
    }
}

/// The same allowed pages among different hidden ones: every hit and every score stays exactly the same, below the size where a sample
/// stands in for the caller's pages and above it, and whether or not hidden pages make a word common.
#[test]
fn hidden_pages_never_change_a_limited_callers_results() {
    let mut r = Random(12);
    let allowed: Pages = (0..12_000).filter(|p| p % 2 == 0).collect();
    let few: Pages = allowed.iter().take(900).collect();
    let own: Vec<(u32, String)> = allowed.iter().map(|p| (p, text(&mut r, 30))).collect();
    let found = |hidden: u64| {
        let (temp, mut r) = (Temp::new(), Random(100 + hidden));
        let index = Keywords::with_most(&Dir::open(&temp.0, None).unwrap(), 1, 256 << 10).unwrap();
        for (i, (page, words)) in own.iter().enumerate() {
            index.put(*page, 1, &[(0, words)]).unwrap();
            if hidden > 0 {
                let more = "w1 w64 w600 w1024 ".repeat(1 + r.below(40));
                for lsn in 1..=1 + r.below(2) as u64 {
                    index.put(page + 1, lsn, &[(0, &text(&mut r, 90)), (1, &more), (2, &more)]).unwrap();
                }
            }
            if i % (700 + hidden as usize * 211) == 0 {
                index.flush().unwrap();
            }
        }
        if hidden == 2 {
            index.purge(&(0..12_000).filter(|p| p % 6 == 1).collect::<Vec<_>>()).unwrap();
        }
        let mut found = Vec::new();
        for query in ["w1 w2 w3", "w1", "w1024 w64", "w5 w600 w1030 w1030", "w64 w65 w9999", "w1 w600 w1024 w70 w12"] {
            for within in [&allowed, &few] {
                found.push(index.search(query, Some(within), 50).unwrap());
            }
        }
        found
    };
    let alone = found(0);
    assert!(alone.iter().all(|hits| hits.len() > 20));
    assert_eq!(alone, found(1));
    assert_eq!(alone, found(2));
}

#[test]
fn an_older_put_changes_nothing_and_a_repeat_adds_nothing() {
    let temp = Temp::new();
    let dir = Dir::open(&temp.0, None).unwrap();
    let index = Keywords::open(&dir, 1).unwrap();
    index.put(7, 5, &[(0, "blue whale"), (1, "red fox")]).unwrap();
    index.put(7, 4, &[(0, "old text")]).unwrap();
    index.flush().unwrap();
    index.put(7, 5, &[(0, "blue whale"), (1, "red fox"), (2, "grey wolf")]).unwrap();
    index.put(7, 5, &[(2, "grey wolf")]).unwrap();
    assert_eq!(index.version(7), Some((5, 3)));
    for _ in 0..2 {
        assert_eq!(index.search("whale", None, 9).unwrap().len(), 1);
        assert_eq!(index.search("wolf", None, 9).unwrap().len(), 1);
        assert!(index.search("old", None, 9).unwrap().is_empty());
        index.flush().unwrap();
    }
    // The store is right if it has an older version than the index.
    index.purge(&[7]).unwrap();
    index.put(7, 3, &[(0, "old text")]).unwrap();
    assert_eq!((index.version(7), index.search("old", None, 9).unwrap().len(), index.search("whale", None, 9).unwrap().len()), (Some((3, 1)), 1, 0));
}

#[test]
fn an_accent_is_found_however_it_was_typed() {
    let temp = Temp::new();
    let index = Keywords::open(&Dir::open(&temp.0, None).unwrap(), 1).unwrap();
    let (one, two) = ("Zo\u{eb} Example", "Zoe\u{308} Example");
    index.put(1, 1, &[(0, one)]).unwrap();
    index.put(2, 1, &[(0, two)]).unwrap();
    index.put(3, 1, &[(0, "Zoe Example")]).unwrap();
    for query in ["Zo\u{eb}", "zoe\u{308}", "ZOE\u{308}"] {
        let found: Pages = index.search(query, None, 5).unwrap().iter().map(|h| h.page).collect();
        assert_eq!(found, [1, 2].into(), "{query}");
        assert_eq!(index.with_all(query, &(0..9).collect()).unwrap(), found);
    }
}

#[test]
fn a_word_is_found_in_its_plural_and_the_other_way() {
    let temp = Temp::new();
    let index = Keywords::open(&Dir::open(&temp.0, None).unwrap(), 1).unwrap();
    index.put(1, 1, &[(0, "The company needs a box, a dish and 1990s glass.")]).unwrap();
    index.put(2, 1, &[(0, "The companies need boxes, dishes, 1990 glasses.")]).unwrap();
    for query in ["company", "companies", "need", "needs", "box", "boxes", "dish", "dishes", "glass", "glasses", "1990", "1990s"] {
        assert_eq!(index.search(query, None, 5).unwrap().len(), 2, "{query}");
    }
    // Endings that are part of the word, and short words, are left alone.
    index.put(3, 1, &[(0, "The bus and the gas analysis.")]).unwrap();
    for query in ["bu", "ga", "analysi"] {
        assert!(index.search(query, None, 5).unwrap().is_empty(), "{query}");
    }
    // The share counts a rare word for more, and a word that no chunk has.
    let share = |query: &str| index.search(query, None, 5).unwrap()[0].share;
    assert_eq!(share("bus gas"), 1.0);
    assert!(share("bus company") > 0.5 && share("bus zither") < 0.5);
}

#[test]
fn a_joined_file_never_brings_back_an_older_version() {
    // Files are joined out of order: the large one with the newest text stays, small older ones around it are joined after it.
    let temp = Temp::new();
    let dir = Dir::open(&temp.0, None).unwrap();
    let index = Keywords::with_most(&dir, 1, 64 << 10).unwrap();
    index.put(1, 1, &[(0, "stale")]).unwrap();
    index.flush().unwrap();
    let filler: Vec<String> = (0..3000).map(|i| format!("filler{i}")).collect();
    index.put(1, 2, &[(0, "fresh"), (1, &filler.join(" "))]).unwrap();
    index.flush().unwrap();
    for page in 2..40 {
        index.put(page, 3, &[(0, "small")]).unwrap();
        index.flush().unwrap();
        assert!(index.search("stale", None, 5).unwrap().is_empty());
        assert_eq!(index.search("fresh", None, 5).unwrap().len(), 1);
    }
    assert!(index.files().len() < 20);
}

#[test]
fn damaged_files_are_reported_and_those_of_another_store_go() {
    let temp = Temp::new();
    let dir = Dir::open(&temp.0, None).unwrap();
    let index = Keywords::open(&dir, 1).unwrap();
    assert!(index.whole());
    for page in 0..3 {
        index.put(page, 1, &[(0, "alpha beta beta"), (1, "alpha gamma gamma")]).unwrap();
        index.flush().unwrap();
    }
    drop(index);
    let mut files: Vec<_> = std::fs::read_dir(&temp.0).unwrap().map(|e| e.unwrap().path()).filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("words-")).collect();
    files.sort();
    assert_eq!(files.len(), 3);

    // Every byte of a file is covered: either the open notices, or the first search that reads it.
    let good = std::fs::read(&files[1]).unwrap();
    for at in 0..good.len() {
        let mut bad = good.clone();
        bad[at] ^= 0x10;
        std::fs::write(&files[1], &bad).unwrap();
        let list = std::fs::read(temp.0.join("files")).unwrap();
        let index = Keywords::open(&dir, 1).unwrap();
        ["alpha", "beta", "gamma"].iter().for_each(|w| assert!(index.search(w, None, 9).unwrap().len() >= 2));
        assert!(!index.whole(), "byte {at}");
        std::fs::write(&files[1], &good).unwrap();
        std::fs::write(temp.0.join("files"), list).unwrap();
    }

    let index = Keywords::open(&dir, 1).unwrap();
    assert!(index.whole() && index.len() == 6);
    drop(index);
    let index = Keywords::open(&dir, 2).unwrap();
    assert!(index.whole() && index.is_empty() && index.pages().is_empty());
    assert_eq!(std::fs::read_dir(&temp.0).unwrap().count(), 1);
}

/// What the engine purges after a start is what `pages` names and the store doesn't have.
#[test]
fn pages_names_every_page_up_to_the_highest_number() {
    let temp = Temp::new();
    let index = Keywords::open(&Dir::open(&temp.0, None).unwrap(), 1).unwrap();
    let all: Pages = [0, 7, 4095, 4096, u32::MAX - 4096, u32::MAX].into();
    all.iter().for_each(|p| index.put(p, 1, &[(0, "whale")]).unwrap());
    assert_eq!(index.pages(), all);
    index.purge(&[7, u32::MAX]).unwrap();
    assert_eq!(index.pages(), [0, 4095, 4096, u32::MAX - 4096].into());
}

/// A file with a damaged word list can't be written again without a page, so all of it goes, and `version` says what is missing.
#[test]
fn a_damaged_file_holds_up_no_purge_and_no_flush() {
    for purge in [true, false] {
        let temp = Temp::new();
        let dir = Dir::open(&temp.0, None).unwrap();
        let index = Keywords::open(&dir, 1).unwrap();
        index.put(1, 1, &[(0, "secret whale")]).unwrap();
        index.put(2, 1, &[(0, "whale whale"), (1, "whale")]).unwrap();
        index.flush().unwrap();
        index.put(2, 1, &[(2, "fox")]).unwrap();
        index.flush().unwrap();
        let path = temp.0.join("words-0000000000000001");
        let mut bytes = std::fs::read(&path).unwrap();
        *bytes.last_mut().unwrap() ^= 0x10;
        std::fs::write(&path, bytes).unwrap();
        if purge {
            index.purge(&[1]).unwrap();
        } else {
            // Enough small files to join them.
            for page in 10..20 {
                index.put(page, 1, &[(0, "small")]).unwrap();
                index.flush().unwrap();
            }
        }
        assert!(!path.exists() && !index.whole());
        assert_eq!((index.version(1), index.version(2)), (None, Some((1, 1))));
        index.put(2, 1, &[(0, "whale whale"), (1, "whale"), (2, "fox")]).unwrap();
        index.flush().unwrap();
        drop(index);
        let index = Keywords::open(&dir, 1).unwrap();
        assert!(index.whole());
        assert_eq!((index.version(1), index.version(2)), (None, Some((1, 3))));
        assert_eq!((index.search("whale", None, 9).unwrap().len(), index.search("secret", None, 9).unwrap().len()), (2, 0));
    }
}

/// Damage that comes after a file was read well once is noticed too, also in words that a search asks for the first time.
#[test]
fn damage_to_a_word_list_is_noticed_after_an_earlier_search_read_it() {
    let temp = Temp::new();
    let dir = Dir::open(&temp.0, None).unwrap();
    let index = Keywords::open(&dir, 1).unwrap();
    index.put(1, 1, &[(0, "alpha")]).unwrap();
    index.put(2, 1, &[(0, "beta gamma gamma")]).unwrap();
    index.flush().unwrap();
    drop(index);
    let path = temp.0.join("words-0000000000000001");
    let good = std::fs::read(&path).unwrap();
    // Three words found in one chunk each: the file ends with the list of words, 24 bytes for each.
    for at in good.len() - 72..good.len() {
        let index = Keywords::open(&dir, 1).unwrap();
        assert_eq!(index.search("alpha", None, 9).unwrap().len(), 1);
        let mut bad = good.clone();
        bad[at] ^= 0x80;
        std::fs::write(&path, &bad).unwrap();
        assert_eq!(index.search("gamma", None, 9).unwrap(), []);
        assert!(!index.whole(), "byte {at}");
        std::fs::write(&path, &good).unwrap();
    }
}

/// A purge writes every file again that holds the page, so no file may be much larger than its limit, whatever the pages are like.
#[test]
fn files_of_very_short_pages_stay_within_their_limit() {
    let most = 64 << 10;
    for long in [0, 1, 40] {
        let (temp, mut r) = (Temp::new(), Random(1));
        let index = Keywords::with_most(&Dir::open(&temp.0, None).unwrap(), 1, most).unwrap();
        for page in 0..20_000 {
            let words = if page < 500 * long { text(&mut r, 60) } else { "whale".into() };
            index.put(page, 1, &[(0, &words)]).unwrap();
        }
        index.flush().unwrap();
        let sizes: Vec<u64> = std::fs::read_dir(&temp.0).unwrap().map(|e| e.unwrap()).filter(|e| e.file_name().to_string_lossy().starts_with("words-")).map(|e| e.metadata().unwrap().len()).collect();
        assert!(sizes.len() > 1 && sizes.iter().all(|s| *s <= most * 3 / 2), "{long}: {sizes:?}");
        assert!(sizes.iter().sum::<u64>() / sizes.len() as u64 > most / 2, "{long}: {sizes:?}");
    }
}

/// A file cut short while it's open is damage too: its pages can still be purged, and searches go on without it.
#[test]
fn a_file_cut_short_holds_up_no_purge_and_no_search() {
    let temp = Temp::new();
    let index = Keywords::open(&Dir::open(&temp.0, None).unwrap(), 1).unwrap();
    index.put(1, 1, &[(0, "secret whale")]).unwrap();
    index.put(2, 1, &[(0, "whale whale")]).unwrap();
    index.flush().unwrap();
    index.put(3, 1, &[(0, "whale")]).unwrap();
    index.flush().unwrap();
    let path = temp.0.join("words-0000000000000001");
    let length = std::fs::metadata(&path).unwrap().len();
    std::fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(length - 1).unwrap();
    assert_eq!(index.search("whale", None, 9).unwrap().iter().map(|h| h.page).collect::<Vec<_>>(), [3]);
    assert!(!index.whole());
    index.purge(&[1]).unwrap();
    assert!(!path.exists());
    assert_eq!([1, 2, 3].map(|p| index.version(p)), [None, None, Some((1, 1))]);
}

/// Twenty thousand words took minutes, and no purge could finish meanwhile.
#[test]
fn a_long_query_counts_its_first_words() {
    let temp = Temp::new();
    let index = Keywords::open(&Dir::open(&temp.0, None).unwrap(), 1).unwrap();
    (0..200).for_each(|p| index.put(p, 1, &[(0, &format!("n{p}"))]).unwrap());
    let query = |n: u32| (0..n).map(|p| format!("n{p} n0 ")).collect::<String>();
    let found = |q: &str| index.search(q, None, 300).unwrap().iter().map(|h| h.page).collect::<Pages>();
    assert_eq!(found(&query(128)), (0..128).collect());
    assert_eq!(found(&query(100_000)), (0..128).collect());
    assert_eq!(index.search(&query(128), None, 300).unwrap(), index.search(&(query(128) + &"n150 n151 ".repeat(9)), None, 300).unwrap());
}
