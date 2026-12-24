//! Other names, on a brain in memory. How search uses them is tested in `gbrain-query`.

mod brain;

use brain::Brain;
use gbrain_steps::called::{alone, others};

/// The other names of what a question names, for this reader.
fn also(b: &Brain, reader: &str, question: &str) -> Vec<String> {
    let mut out: Vec<String> = others(&b.seen_by(reader), question).unwrap().into_iter().map(|c| c.name).collect();
    out.sort();
    out
}

#[test]
fn other_names_come_from_titles_and_aliases() {
    let mut b = Brain::default();
    let alice = b.page("people/alice-example", "Alice Example");
    b.alias(alice, "Lix Quill");
    b.alias(alice, "Zed");
    b.page("projects/dune", "Dune");
    for (question, names) in [
        ("What can't Lix Quill eat?", vec!["Alice Example", "Zed"]),
        ("What can't Alice Example eat?", vec!["Lix Quill", "Zed"]),
        ("What can't Zed eat?", vec!["Alice Example", "Lix Quill"]),
        ("what can't lix quill eat?", vec!["Alice Example", "Zed"]),
        // The question has them already, or has none.
        ("Is Lix Quill Zed or Alice Example?", vec![]),
        ("Who leads Dune?", vec![]),
        ("What can't Bob Example eat?", vec![]),
        ("What is on the menu?", vec![]),
    ] {
        assert_eq!(also(&b, "alice", question), names, "{question}");
    }
}

#[test]
fn a_name_of_two_pages_stands_for_neither() {
    let mut b = Brain::default();
    for slug in ["people/alice-example", "people/bob-example"] {
        let page = b.page(slug, &slug[7..]);
        b.alias(page, "Lix Quill");
    }
    assert_eq!(also(&b, "alice", "What can't Lix Quill eat?"), [""; 0]);
}

#[test]
fn a_name_that_only_a_hidden_page_gives_is_never_used() {
    let mut b = Brain::default();
    let [open, hidden] = ["people/alice-example", "private/quill"].map(|slug| {
        let page = b.page(slug, "Alice Example");
        b.alias(page, if slug.starts_with("people") { "Lix Quill" } else { "Copper Kettle" });
        page
    });
    b.only(hidden, &["bob"]);
    assert_eq!(also(&b, "alice", "What can't Alice Example eat?"), ["Lix Quill"]);
    assert_eq!(also(&b, "bob", "What can't Copper Kettle eat?"), ["Alice Example"]);
    assert_eq!(also(&b, "alice", "What can't Copper Kettle eat?"), [""; 0]);
    b.only(open, &["bob"]);
    assert_eq!(also(&b, "alice", "What can't Lix Quill eat?"), [""; 0]);
}

#[test]
fn a_question_that_is_nothing_but_another_name_means_each_page_that_has_it() {
    let mut b = Brain::default();
    let [alice, bob] = ["alice", "bob"].map(|who| {
        let page = b.page(&format!("people/{who}"), who);
        b.alias(page, "Lix Quill");
        page
    });
    b.page("notes/zed", "Zed");
    b.only(bob, &["bob"]);
    for text in ["Lix Quill", "lix quill?", " LIX-QUILL "] {
        assert_eq!(alone(&b.seen_by("alice"), text).unwrap(), [alice], "{text}");
        assert_eq!(alone(&b.seen_by("bob"), text).unwrap(), [alice, bob], "{text}");
    }
    for text in ["Zed", "What did Lix Quill say?", "Lix", "?", ""] {
        assert_eq!(alone(&b.seen_by("bob"), text).unwrap(), [0; 0], "{text}");
    }
}
