//! What this reader does in its own way, and means to.

use gbrain_pages::Files;
use gbrain_records::files::{Pages, Text};

fn read(path: &str, text: &str) -> Text {
    let read = Files.read("s", path, text.as_bytes());
    read.unwrap().expect("a page")
}
fn why(text: &str) -> String {
    Files.read("s", "notes/a.md", text.as_bytes()).unwrap_err()
}
fn facts(t: &Text) -> Vec<&str> {
    t.content.facts.iter().map(|(f, _)| &*f.text).collect()
}
fn links(t: &Text) -> Vec<(&str, &str)> {
    let links = t.content.links.iter();
    links.map(|(to, l)| (&**to, &*l.kind)).collect()
}
fn passages(t: &Text) -> String {
    t.content.chunks.iter().map(|c| &*c.text).collect()
}
fn table(rows: &str) -> String {
    format!(
        "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n{rows}<!--- gbrain:facts:end -->\n"
    )
}
fn row(n: u32, claim: &str, visibility: &str) -> String {
    format!("| {n} | {claim} | fact | 0.9 | {visibility} | medium |  |  | chat |  |\n")
}

#[test]
fn every_facts_table_of_a_page_counts() {
    let (one, two) = (
        table(&row(1, "One", "world")),
        table(&row(2, "Two", "world")),
    );
    let t = read("notes/a.md", &format!("# A\n\n{one}\nBetween\n\n{two}"));
    assert_eq!(facts(&t), ["One", "Two"]);
}

#[test]
fn what_is_private_on_an_open_page_is_in_no_passage_and_no_link() {
    let rows = row(1, "Open", "world") + &row(2, "Secret [[people/bob-example]]", "private");
    let t = read("notes/a.md", &format!("# A\n\nText\n\n{}", table(&rows)));
    assert_eq!(facts(&t), ["Open", "Secret [[people/bob-example]]"]);
    assert_eq!(t.content.facts[1].0.visibility, "private");
    assert!(passages(&t).contains("Open") && !passages(&t).contains("Secret"));
    assert_eq!(links(&t), []);
}

#[test]
fn a_row_that_cannot_be_read_is_named_and_in_no_passage() {
    let rows = row(1, "Fine", "world") + &row(2, "Whose", "everybody");
    let t = read("notes/a.md", &format!("# A\n\n{}", table(&rows)));
    assert_eq!(facts(&t), ["Fine"]);
    assert_eq!(t.skipped.len(), 1, "{:?}", t.skipped);
    assert!(!passages(&t).contains("Whose"));
}

#[test]
fn a_table_without_an_end_hides_what_follows() {
    let open =
        table(&row(1, "Perhaps private", "private")).replace("<!--- gbrain:facts:end -->\n", "");
    let t = read("notes/a.md", &format!("# A\n\nText\n\n{open}"));
    assert_eq!(facts(&t), [""; 0]);
    assert_eq!(t.skipped.len(), 1, "{:?}", t.skipped);
    assert!(passages(&t).contains("Text") && !passages(&t).contains("Perhaps"));
}

#[test]
fn a_page_whose_mark_is_unclear_is_not_read_as_open() {
    assert!(why("---\nvisibility: privat\n---\nx\n").contains("visibility"));
    assert!(why("---\nVisibility: private\n---\nx\n").contains("visibility"));
    assert!(why("---\nvisibility: private\nvisibility: world\n---\nx\n").contains("twice"));
    assert!(why("---\nvisibility: private\nNo end\n").contains("---"));
}

#[test]
fn a_page_is_named_by_its_path() {
    let t = read(
        "notes/a.md",
        "---\nslug: people/bob-example\ntitle: A\n---\nx\n",
    );
    assert_eq!(t.content.page.slug, "notes/a");
}

#[test]
fn a_readme_in_a_folder_is_a_page_if_it_says_what_it_is() {
    let is = |text: &str| {
        Files
            .read("s", "notes/README.md", text.as_bytes())
            .unwrap()
            .is_some()
    };
    assert!(!is("# About this folder\n"));
    assert!(is("---\ntype: note\n---\nx\n"));
    assert!(is("---\nvisibility: private\n---\nx\n"));
}

#[test]
fn a_bare_name_in_a_field_is_looked_for_in_the_folders_of_its_kind() {
    let t = read("companies/a.md", "---\ninvestors: [bob-example]\n---\nx\n");
    let to: Vec<_> = links(&t).iter().map(|(to, _)| to.to_string()).collect();
    for folder in ["companies", "funds", "people"] {
        assert!(to.contains(&format!("{folder}/bob-example")), "{to:?}");
    }
}

#[test]
fn a_head_that_repeats_itself_without_end_is_refused() {
    let mut head = "a0: &a0 xxxxxxxxxxxxxxxx\n".to_string();
    for n in 1..30 {
        let from = n - 1;
        head += &format!("a{n}: &a{n}\n  - *a{from}\n  - *a{from}\n");
    }
    assert!(
        Files
            .read("s", "notes/a.md", format!("---\n{head}---\nx\n").as_bytes())
            .is_err()
    );
}
