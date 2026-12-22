//! Two callers ask one invented brain the same question, on the real store and indexes. `cargo run -p gbrain-query --example two_callers`

#[path = "../tests/common/mod.rs"]
mod common;

use common::*;
use gbrain_query::{Answer, Mode};

fn show(name: &str, a: &Answer) {
    println!(
        "\n{name}\n  ran {:?}, asked {:?}, complete {}, degraded {}",
        a.mode,
        a.asked,
        a.finished,
        serde_json::to_string(&a.degraded).unwrap()
    );
    for (i, r) in a.results.iter().enumerate() {
        let votes: Vec<String> = r
            .votes
            .iter()
            .map(|v| format!("{:?} #{} ({:.3})", v.arm, v.rank, v.score))
            .collect();
        let c = &r.citation;
        println!(
            "  {}. {:<28} {:.3}  {}\n     \"{}\"  [{} {:?} at {:?}]",
            i + 1,
            c.slug,
            r.score,
            votes.join(", "),
            r.text,
            c.revision,
            c.part.as_deref(),
            c.bytes
        );
    }
}

fn main() {
    let b = Brain::new();
    b.put(
        New::page(
            "projects/arm-example",
            "Gripper notes",
            &["acme-example builds a warehouse robot arm with a soft gripper."],
        )
        .near(&[toward(0.80, 1)]),
    );
    b.put(
        New::page(
            "projects/picker-example",
            "Picker",
            &["The picking machine from widget-example lifts boxes all night."],
        )
        .near(&[toward(0.90, 2)]),
    );
    b.put(
        New::page(
            "meetings/robot-example",
            "Robot safety",
            &["alice-example asked who signs off robot safety tests."],
        )
        .near(&[toward(0.30, 3)]),
    );
    b.put(
        New::page(
            "notes/lunch-example",
            "Lunch",
            &["bob-example prefers noodles."],
        )
        .near(&[toward(0.05, 4)]),
    );
    b.put(
        New::page(
            "private/robot-arm-example",
            "Robot arm",
            &["Robot arm robot arm: fund-a leads the robot arm round."],
        )
        .near(&[toward(0.99, 5)]),
    );
    b.rule("private/", &["alice"]);

    let question = "robot arm";
    println!(
        "Question: {question:?}. Only alice may read private/, by a folder rule. The question's embedding is given."
    );
    for who in ["alice", "bob"] {
        for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
            show(
                &format!("== {who}, {mode:?} =="),
                &b.ask(who, question, mode),
            );
        }
    }
    let mut no_vector = ask(question, Mode::Hybrid);
    no_vector.vector = None;
    show(
        "== bob, hybrid asked, no question embedding ==",
        &b.search().query(&caller("bob"), &no_vector).unwrap(),
    );
    show(
        "== an unknown caller ==",
        &b.ask("nobody", question, Mode::Hybrid),
    );
}
