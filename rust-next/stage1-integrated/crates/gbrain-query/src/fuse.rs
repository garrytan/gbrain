//! Combines ranked lists by rank, as `src/core/search/rrf-page-fusion.ts` does: a page gets `1 / (60 + rank)` from each list it is in.
//!
//! Each list holds a page once, with its best chunk. If two lists chose different chunks, the one with the better rank carries the page's
//! score and the other keeps only its own share, so a page's second passage never pushes out another page.

use serde::Serialize;

pub const K: f64 = 60.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Arm {
    Vector,
    Keyword,
}

/// One list's say on a page.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Vote {
    pub arm: Arm,
    /// From 1.
    pub rank: usize,
    /// A cosine from the vector list, BM25+ from the keyword list. The two can't be compared.
    pub score: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub page: u32,
    pub text_lsn: u64,
    pub chunk: u32,
    pub score: f64,
    pub votes: Vec<Vote>,
}

pub struct Ranked {
    pub page: u32,
    pub text_lsn: u64,
    pub chunk: u32,
    pub score: f64,
}

/// Best first. Scores run up to 1, for the best page. Ties keep the order of the first list.
pub fn fuse(lists: &[(Arm, Vec<Ranked>)]) -> Vec<Entry> {
    struct Group {
        entries: Vec<Entry>,
        votes: Vec<Vote>,
        total: f64,
    }
    let mut groups: Vec<Group> = Vec::new();
    let mut at = std::collections::HashMap::new();
    for (arm, list) in lists {
        for (i, r) in list.iter().enumerate() {
            let share = 1.0 / (K + i as f64);
            let vote = Vote {
                arm: *arm,
                rank: i + 1,
                score: r.score,
            };
            let g = *at.entry(r.page).or_insert_with(|| {
                groups.push(Group {
                    entries: Vec::new(),
                    votes: Vec::new(),
                    total: 0.0,
                });
                groups.len() - 1
            });
            let g = &mut groups[g];
            g.total += share;
            g.votes.push(vote.clone());
            if let Some(e) = g.entries.iter_mut().find(|e| e.chunk == r.chunk) {
                e.score += share;
                e.votes.push(vote);
            } else {
                g.entries.push(Entry {
                    page: r.page,
                    text_lsn: r.text_lsn,
                    chunk: r.chunk,
                    score: share,
                    votes: vec![vote],
                });
            }
        }
    }
    let most = groups.iter().map(|g| g.total).fold(0.0, f64::max);
    let mut out = Vec::new();
    for mut g in groups {
        let lead = (0..g.entries.len()).reduce(|a, b| {
            if g.entries[b].score > g.entries[a].score {
                b
            } else {
                a
            }
        });
        if let Some(lead) = lead {
            let own = g.entries[lead].score;
            g.entries[lead].score = g.total;
            g.entries[lead].votes = g.votes;
            out.extend(
                g.entries
                    .into_iter()
                    .enumerate()
                    .map(|(i, e)| (if i == lead { own } else { e.score }, e)),
            );
        }
    }
    out.sort_by(|(own_a, a), (own_b, b)| b.score.total_cmp(&a.score).then(own_b.total_cmp(own_a)));
    out.into_iter()
        .map(|(_, mut e)| {
            e.score /= most;
            e
        })
        .collect()
}

/// Whether two passages of one page say nearly the same: more than 85% of their words are shared.
pub fn alike(a: &str, b: &str) -> bool {
    use std::collections::HashSet;
    let words = |t: &str| {
        t.to_lowercase()
            .split_whitespace()
            .map(str::to_owned)
            .collect::<HashSet<_>>()
    };
    let (a, b) = (words(a), words(b));
    let both = a.intersection(&b).count();
    both as f64 > 0.85 * (a.len() + b.len() - both) as f64
}

/// A caller may sort by score, so none is lower than the one after it.
pub fn never_rising(entries: &mut [Entry]) {
    let mut least = 0.0_f64;
    for e in entries.iter_mut().rev() {
        least = least.max(e.score);
        e.score = least;
    }
}
