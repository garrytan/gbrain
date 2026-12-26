//! Combines ranked lists. A page gets up to one point from each list it is in, by how well it fits and not by its rank: a long passage has
//! some of the question's words by chance, and a list of nearest pages is full even if none is near.
//!
//! Each list holds a page once, with its best chunk. If two lists chose different chunks, the one with more points carries the page's score
//! and the other keeps only its own.

use serde::Serialize;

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
    /// A cosine from the vector list, BM25+ times the share of the words from the keyword list. The two can't be compared.
    pub score: f64,
    /// The other name that the passage uses, for a list of pages that go by another name than the question does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub called: Option<String>,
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
    /// `Hit::share`.
    pub share: f64,
    pub called: Option<String>,
}

/// What each place in a list is worth: 1 for the best score, 0 for the score of any page, which is that of the last place. A keyword list with
/// fewer than `pool` pages has every page with one of the words, so any other page has 0.
///
/// Beside a vector list, keyword points only count for the share of the question's words that the chunk has.
fn points(arm: Arm, list: &[Ranked], pool: usize, alone: bool) -> Vec<f64> {
    let (Some(first), Some(last)) = (list.first(), list.last()) else { return vec![] };
    let any = if arm == Arm::Keyword && list.len() < pool { 0.0 } else { last.score };
    let part = |r: &Ranked| if first.score > any { (r.score - any) / (first.score - any) } else { 1.0 };
    let one = |r: &Ranked| if arm == Arm::Vector || alone { part(r) } else { part(r) * r.share };
    list.iter().map(one).collect()
}

/// `pool` is how many pages were asked for in each list. Best first. Scores run up to 1, for the best page. Ties keep the order of the first list.
pub fn fuse(lists: &[(Arm, Vec<Ranked>)], pool: usize) -> Vec<Entry> {
    struct Group {
        entries: Vec<Entry>,
        votes: Vec<Vote>,
        total: f64,
    }
    let mut groups: Vec<Group> = Vec::new();
    let mut at = std::collections::HashMap::new();
    for (arm, list) in lists {
        for (i, (r, points)) in list.iter().zip(points(*arm, list, pool, lists.len() == 1)).enumerate() {
            let vote = Vote {
                arm: *arm,
                rank: i + 1,
                score: r.score,
                called: r.called.clone(),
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
            g.total += points;
            g.votes.push(vote.clone());
            if let Some(e) = g.entries.iter_mut().find(|e| e.chunk == r.chunk) {
                e.score += points;
                e.votes.push(vote);
            } else {
                g.entries.push(Entry {
                    page: r.page,
                    text_lsn: r.text_lsn,
                    chunk: r.chunk,
                    score: points,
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
            e.score = if most > 0.0 { e.score / most } else { 0.0 };
            e
        })
        .collect()
}

/// One of `asked`, then one of `other`, and so on. Which of the two names the answer uses can't be told beforehand, and this way neither pushes
/// out one of the other's best five of ten. A passage that is in both stands where it comes first.
pub fn beside(asked: Vec<Entry>, other: Vec<Entry>) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    let mut placed = std::collections::HashSet::new();
    let mut lists = [asked.into_iter(), other.into_iter()];
    loop {
        let before = out.len();
        for list in &mut lists {
            if let Some(mut e) = list.find(|e| placed.insert((e.page, e.chunk))) {
                e.score = out.last().map_or(e.score, |last| e.score.min(last.score));
                out.push(e);
            }
        }
        if out.len() == before {
            return out;
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn list(pages: impl IntoIterator<Item = u32>, called: Option<&str>) -> Vec<Entry> {
        let ranked = pages.into_iter().map(|page| Ranked { page, text_lsn: 1, chunk: 0, score: 1.0, share: 1.0, called: called.map(str::to_owned) }).collect();
        fuse(&[(Arm::Vector, ranked)], 50)
    }

    #[test]
    fn the_best_five_of_ten_stay_beside_pages_with_another_name() {
        // 2 is in both lists and takes one place, its better one. 12 is nearly last in the first list.
        let out = beside(list(1..=12, None), list([2, 12, 21, 22, 23], Some("Lix")));
        assert_eq!(out.iter().map(|e| e.page).collect::<Vec<_>>(), [1, 2, 3, 12, 4, 21, 5, 22, 6, 23, 7, 8, 9, 10, 11]);
        assert!(out.windows(2).all(|p| p[0].score >= p[1].score));
        assert_eq!(out.iter().filter(|e| e.votes[0].called.is_some()).map(|e| e.page).collect::<Vec<_>>(), [2, 12, 21, 22, 23]);
        assert_eq!(beside(list(1..=3, None), vec![]), list(1..=3, None));
        assert_eq!(beside(vec![], list(1..=3, None)), list(1..=3, None));
    }
}
