//! What this reader does in its own way, and means to.

use gbrain_pages::Files;
use gbrain_records::files::{Pages, Text};
use gbrain_records::rows::Withdrawal;
use gbrain_records::trust::OWN;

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

/// The note is the last part of the cell, word for word. Anything else there is ordinary text.
#[test]
fn a_note_says_who_made_a_claim() {
    let notes = [
        ("origin: outside text", "external_untrusted"),
        ("from the call \\| origin: agent", "agent_written"),
        (
            "superseded by #1 \\| origin: outside text",
            "external_untrusted",
        ),
        ("origin: user, told to an agent", "agent_written"),
        (
            "origin: agent \\| origin: outside text",
            "external_untrusted",
        ),
        ("Origin: agent", OWN),
        ("origin: agent \\| and more", OWN),
        ("its origin: agent", OWN),
        ("", OWN),
    ];
    let mut rows = String::new();
    for (n, (context, _)) in notes.iter().enumerate() {
        rows += &format!(
            "| {} | Claim {n} | fact | 0.9 | world | medium |  |  | chat | {context} |\n",
            n + 1
        );
    }
    let t = read("notes/a.md", &format!("# A\n\n{}", table(&rows)));
    let trust: Vec<_> = t.content.facts.iter().map(|(f, _)| &*f.trust).collect();
    assert_eq!(trust, notes.map(|n| n.1));
    // On a page that an agent wrote, a note can't make a claim more than that.
    let t = read(
        "notes/a.md",
        &format!(
            "---\ntrust_tier: agent_written\n---\n# A\n\n{}",
            table(&rows)
        ),
    );
    for ((f, _), (note, trust)) in t.content.facts.iter().zip(notes) {
        let least = if trust == OWN { "agent_written" } else { trust };
        assert_eq!(f.trust, least, "{note}");
    }
    let t = read("notes/a.md", &format!("# A\n\n{}", table(&rows)));
    let said: Vec<_> = t
        .content
        .facts
        .iter()
        .filter(|(f, _)| f.kept["content_origin"] == "user_said")
        .map(|(f, _)| &*f.text)
        .collect();
    assert_eq!(said, ["Claim 3"]);
}

#[test]
fn a_row_can_name_whom_it_is_about_where_no_page_is_meant() {
    let text = "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n| 1 | Likes tea | fact | 0.9 | world | medium |  |  | chat |  | people/alice-example |\n| 2 | It rains | fact | 0.9 | world | medium |  |  | chat |  |  |\n<!--- gbrain:facts:end -->\n";
    for page in ["memory/unattributed.md", "talks/may/memory/unattributed.md"] {
        let t = read(page, text);
        let about: Vec<_> = t.content.facts.iter().map(|(_, a)| a.as_deref()).collect();
        assert_eq!(about, [Some("people/alice-example"), None]);
    }
    let t = read("notes/a.md", text);
    assert_eq!((facts(&t), t.skipped.len()), (vec!["It rains"], 1));
}

/// The same six that today's GBrain is tested with.
#[test]
fn a_withdrawal_is_the_same_file_in_both() {
    let all = include_str!("../../../../../test/fixtures/withdrawal-files/examples.json");
    let all: Vec<serde_json::Value> = serde_json::from_str(all).unwrap();
    assert!(all.len() >= 6);
    for e in &all {
        let of = |k: &str| e[k].as_str().unwrap();
        let w = Withdrawal::of(
            "s",
            of("visibility"),
            of("subject"),
            of("claim"),
            of("withdrawn_on"),
        );
        assert_eq!(
            (&*w.fingerprint, &*w.path(), &*w.text()),
            (of("fingerprint"), of("path"), of("file"))
        );
        let read = |path: &str, text: &str| Files.withdrawal("s", path, text.as_bytes());
        assert_eq!(read(of("path"), of("file")), Some(Ok(w.clone())));
        let other = of("file")
            .replace('\n', "\r\n")
            .replace("withdrawn_on: \"", "more: [1]\r\nwithdrawn_on: \"");
        assert_eq!(read(of("path"), &other), Some(Ok(w.clone())));
        // Not what the name says, and not all there.
        let later = of("file").replace(of("withdrawn_on"), "2027-01-01");
        for bad in [&later, "---\nvisibility: world\n---\n", "x", ""] {
            assert!(read(of("path"), bad).unwrap().is_err(), "{bad}");
        }
        assert_eq!(read("notes/a.md", of("file")), None);
        assert_eq!(Files.slug(of("path")), None);
    }
}

#[test]
fn a_fact_begins_and_ends_at_the_time_that_its_row_says() {
    let head = "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |\n|--|--|--|--|--|--|--|--|--|\n";
    for (says, is) in [
        ("2026-03-01T10:30:00Z", "2026-03-01T10:30:00Z"),
        ("2026-03-01T10:30:00.250+02:00", "2026-03-01T10:30:00.250+02:00"),
        ("2026-03-01t10:30-0300", "2026-03-01T10:30-0300"),
        ("2026-03-01 10:30", "2026-03-01T10:30"),
        ("2026-03-01", "2026-03-01"),
        ("2026-03", "2026-03-01"),
        ("2026", "2026-01-01"),
        // There is no such time.
        ("2026-03-01T24:00:00Z", "2026-03-01"),
        ("2026-03-01T1:30", "2026-03-01"),
        ("2026-03-01T10:30:00.Z", "2026-03-01"),
        ("2026-03-01T10:30+2é", "2026-03-01"),
        ("2026-03-01T10:30:00Zx", "2026-03-01"),
        ("2026-03-01 in the morning", "2026-03-01"),
        ("2026-02-30T10:30:00Z", ""),
    ] {
        let row = format!("| 1 | It rains | fact | 1.0 | world | medium | {says} | {says} | chat |\n");
        let t = read("notes/a.md", &format!("{head}{row}<!--- gbrain:facts:end -->\n"));
        let f = &t.content.facts[0].0;
        assert_eq!(f.valid_until, is, "{says}");
        assert!(is.is_empty() || f.valid_from == is, "{says}: {}", f.valid_from);
    }
}
