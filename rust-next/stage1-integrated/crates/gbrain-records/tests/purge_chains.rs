//! Every order of purging, deleting, restoring and saving again, on three pages made one from the other. None of these says anything about who may
//! read, so each page that is there keeps exactly the readers it had. `DEPTH=4` tries longer orders.

#[path = "common/chain.rs"]
mod chain;

use chain::*;

#[test]
fn no_order_of_purging_deleting_restoring_and_saving_again_changes_who_reads() {
    let depth: usize = std::env::var("DEPTH").map_or(3, |d| d.parse().unwrap());
    let failed = std::sync::atomic::AtomicBool::new(false);
    let total: usize = std::thread::scope(|s| {
        (0..FIRST.len())
            .map(|first| s.spawn(move || orders(first, depth)))
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| {
                t.join().unwrap_or_else(|_| {
                    failed.store(true, std::sync::atomic::Ordering::Relaxed);
                    0
                })
            })
            .sum()
    });
    println!("{total} orders");
    assert!(!failed.into_inner() && total > 100);
}

fn orders(first: usize, depth: usize) -> usize {
    let d = std::env::temp_dir().join(format!("records-chains-{first}-{}", std::process::id()));
    let e = brain(&d);
    // What they read before anything happens to the chain.
    let plain: Vec<Chain> = CHAINS
        .iter()
        .map(|made| Chain {
            made,
            first,
            at: format!("plain {made}"),
        })
        .collect();
    for c in &plain {
        run(&e, c, &[], |c| c).unwrap();
    }
    let expected = readers(&e, &plain);
    assert!(
        expected.iter().flatten().all(Option::is_some)
            && expected.iter().flatten().any(|b| b.unwrap() != 0),
        "control: somebody reads something"
    );
    let mut done = Vec::new();
    for made in CHAINS {
        each_order(depth, |steps| {
            let chain = Chain {
                made,
                first,
                at: format!("{made} {steps:?}"),
            };
            if run(&e, &chain, steps, |c| c).is_some() {
                done.push((chain, steps.to_vec()));
            }
        });
    }
    let chains: Vec<Chain> = done.iter().map(|d| d.0.clone()).collect();
    // The record of a purged page never opens anything. So an event whose meeting is purged is closed, as one whose meeting is missing is, and a member
    // who reads only what names it loses what named it through the purged page.
    let carol: u32 = (0..4 * callers().len())
        .filter(|b| callers()[b % callers().len()].0 == "carol")
        .map(|b| 1 << b)
        .sum();
    let check = |found: Vec<[Option<u32>; 3]>, when: &str| {
        let (mut wider, mut other) = (Vec::new(), Vec::new());
        for ((chain, steps), found) in done.iter().zip(&found) {
            let before = expected[CHAINS.iter().position(|m| *m == chain.made).unwrap()];
            let changed = (0..3)
                .filter_map(|n| Some((n, before[n].unwrap(), found[n]?)))
                .filter(|(_, was, is)| is & !was != 0 || was & !is & !carol != 0);
            let (new, gone) = changed.fold(
                (String::new(), String::new()),
                |(new, gone), (n, was, is)| {
                    (
                        new + &if is & !was != 0 {
                            format!(
                                " the {} page to {:?}",
                                ["first", "second", "third"][n],
                                names(is & !was)
                            )
                        } else {
                            String::new()
                        },
                        gone + &format!(
                            " the {} page to {:?}",
                            ["first", "second", "third"][n],
                            names(was & !is)
                        ),
                    )
                },
            );
            let order = format!(
                "made as {}; the first page: {}; {}:",
                chain.made,
                FIRST[first],
                tell(steps)
            );
            if !new.is_empty() {
                wider.push(format!("{order} opened{new}"));
            } else if !gone.is_empty() && chain.made != "event, note" {
                other.push(format!("{order} closed{gone}"));
            }
        }
        println!(
            "first page {:?}, {when}: {} orders, {} opened a page to somebody new, {} closed one to somebody",
            FIRST[first],
            done.len(),
            wider.len(),
            other.len()
        );
        assert!(
            wider.is_empty() && other.is_empty(),
            "{when}: {} of {} orders opened a page and {} closed one. The first of each:\n{:?}\n{:?}",
            wider.len(),
            done.len(),
            other.len(),
            wider.first(),
            other.first()
        );
    };
    check(readers(&e, &chains), "at once");
    drop(e);
    check(readers(&open(&d), &chains), "after a restart");
    let _ = std::fs::remove_dir_all(&d);
    done.len()
}
