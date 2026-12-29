//! What links to a page, the pages around it and pages by a part of their name, for whoever asks, in a brain that follows repositories.

mod team;

use gbrain_query::links::{Ask, Backlinks, Graph, Told, Ways};
use gbrain_records::rows::{Change, Source};
use gbrain_records::store::Error;
use serde_json::{Value, json};
use team::{Test, caller};

impl Test {
    fn links(&self, who: &str, ask: &Ask) -> Told {
        let brain = self.brain();
        brain.links(|| caller(brain, who), ask).unwrap().1
    }
    fn refused(&self, ask: &Ask) -> String {
        match self.brain().links(|| caller(self.brain(), "olga"), ask) {
            Err(Error::Refused(why)) => why,
            other => panic!("{other:?}"),
        }
    }
    fn to(&self, who: &str, slug: &str) -> Vec<String> {
        said(&self.links(who, &Ask::Backlinks(to(slug))))
    }
    fn names(&self, who: &str, partial: &str) -> Vec<String> {
        let told = self.links(who, &Ask::Names { partial: partial.into() });
        told.rows.iter().map(|r| r.as_str().unwrap().into()).collect()
    }
    fn walk(&self, who: &str, ask: &Graph) -> Vec<String> {
        let rows = self.links(who, &Ask::Graph(ask.clone())).rows;
        rows.iter().map(|r| format!("{} {} {} {}", r["depth"], text(r, "from_slug"), text(r, "link_type"), text(r, "to_slug"))).collect()
    }
}
fn to(slug: &str) -> Backlinks {
    Backlinks { slug: slug.into(), limit: 100, ..Backlinks::default() }
}
fn from(slug: &str, depth: usize) -> Graph {
    Graph { slug: slug.into(), depth, ..Graph::default() }
}
fn text<'a>(row: &'a Value, field: &str) -> &'a str {
    row[field].as_str().unwrap_or("-")
}
fn said(told: &Told) -> Vec<String> {
    told.rows.iter().map(|r| format!("{} {} by {}", text(r, "from_slug"), text(r, "link_type"), text(r, "origin_slug"))).collect()
}
fn table(rows: &str) -> String {
    format!("\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n{rows}<!--- gbrain:links:end -->\n")
}
/// Alice works at Acme, Bob did until 2025 and is on its board, and there was a meeting.
fn small(name: &str) -> Test {
    let t = Test::new(name);
    t.write("team", "companies/acme-example", "---\ntype: company\ntitle: Acme Example\nkey_people: [people/alice-example]\n---\n# Acme Example\n\nMakes widgets.\n");
    t.write("team", "people/alice-example", "---\ntype: person\ntitle: Alice Example\ncompany: companies/acme-example\n---\n# Alice Example\n\nShe met [[people/bob-example]] in Lisbon.\n");
    t.write(
        "team",
        "people/bob-example",
        &format!("---\ntype: person\ntitle: Bob Example\nstatus: active\n---\n# Bob Example\n\nBuilds things.\n{}", table("| companies/acme-example | works_at | manual | 2020-02-01 | 2025-06-30 | was its engineer |\n| companies/acme-example | board_member | manual | | | |\n")),
    );
    t.write(
        "team",
        "meetings/kickoff",
        "---\ntype: meeting\ntitle: Kickoff\ndate: 2026-03-01\nattendees: [people/alice-example, people/bob-example]\n---\n# Kickoff\n\nAbout [Acme](../companies/acme-example.md).\n",
    );
    t
}

#[test]
fn a_page_knows_what_links_to_it_and_from_when_to_when() {
    let t = small("backlinks");
    let now = ["meetings/kickoff mentions by -", "people/alice-example works_at by companies/acme-example", "people/alice-example works_at by people/alice-example"];
    let mut with_bob = now.to_vec();
    with_bob.push("people/bob-example board_member by people/bob-example");
    assert_eq!(t.to("bob", "companies/acme-example"), with_bob);
    let told = t.links("bob", &Ask::Backlinks(to("companies/acme-example")));
    assert_eq!((told.hidden, told.next), (1, None));
    assert_eq!((&told.rows[2]["origin_field"], &told.rows[2]["context"]), (&json!("company"), &json!("frontmatter.company: companies/acme-example")));
    assert_eq!((&told.rows[3]["origin_field"], &told.rows[3]["page_status"], &told.rows[3]["status"]), (&json!("links_fence"), &json!("active"), &json!(null)));

    let all = t.links("bob", &Ask::Backlinks(Backlinks { all: true, ..to("companies/acme-example") }));
    let was = all.rows.iter().find(|r| r["from_slug"] == "people/bob-example" && r["link_type"] == "works_at").unwrap();
    assert_eq!((&was["status"], &was["stints"]), (&json!("ended"), &json!([{ "from": "2020-02-01", "until": "2025-06-30" }])));
    assert_eq!((all.rows.len(), all.hidden), (5, 0));
    let then = |day: &str| said(&t.links("bob", &Ask::Backlinks(Backlinks { as_of: Some(day.into()), ..to("companies/acme-example") }))).len();
    assert_eq!((then("2024-01-01"), then("2025-06-29"), then("2025-06-30"), then("2019-01-01")), (5, 5, 4, 4));
    // A meeting's attendees attended it.
    assert_eq!(t.to("bob", "meetings/kickoff"), ["people/alice-example attended by meetings/kickoff", "people/bob-example attended by meetings/kickoff"]);
    // Whoever asks for a page that isn't there hears nothing.
    assert_eq!(t.to("bob", "people/nobody"), [""; 0]);
}

#[test]
fn a_list_goes_on_where_it_stopped() {
    let t = small("on");
    let whole = t.to("bob", "companies/acme-example");
    let (mut after, mut rows) = (None, Vec::new());
    loop {
        let told = t.links("bob", &Ask::Backlinks(Backlinks { limit: 1, after: after.clone(), ..to("companies/acme-example") }));
        rows.extend(said(&told));
        after = told.next;
        if after.is_none() {
            break;
        }
    }
    assert_eq!(rows, whole);

    let by_page = |limit, after| t.links("bob", &Ask::Backlinks(Backlinks { by_page: true, limit, after, ..to("companies/acme-example") }));
    let told = by_page(10, None);
    let row = |slug: &str| told.rows.iter().find(|r| r["slug"] == slug).unwrap();
    // The day a page has of its own, or else the one it was made on.
    assert_eq!((told.total, &told.rows[2], text(row("meetings/kickoff"), "date"), text(row("meetings/kickoff"), "date_source")), (3, row("meetings/kickoff"), "2026-03-01", "date"));
    assert!(text(row("people/alice-example"), "date") > "2026-03-01" && row("people/alice-example")["date_source"] == "fallback", "{:?}", told.rows);
    assert_eq!((text(row("meetings/kickoff"), "preview"), text(row("people/alice-example"), "preview")), ("About [Acme](../companies/acme-example.md).", "She met [[people/bob-example]] in Lisbon."));
    assert!(text(row("people/bob-example"), "preview").starts_with("Builds things. "));
    let first = by_page(1, None);
    assert_eq!((first.total, &first.rows[..]), (3, &told.rows[..1]));
    assert_eq!(by_page(10, first.next).rows, told.rows[1..]);

    let of = |kind: &str| t.links("bob", &Ask::Backlinks(Backlinks { kind: Some(kind.into()), ..to("companies/acme-example") }));
    assert_eq!((said(&of("meeting")), of("meeting").kinds), (vec!["meetings/kickoff mentions by -".to_owned()], None));
    let (here, anywhere) = of("company").kinds.unwrap();
    assert_eq!((here.into_iter().collect::<Vec<_>>(), anywhere.len()), (vec!["meeting".into(), "person".into()], 3));
}

#[test]
fn a_walk_goes_from_page_to_page() {
    let t = small("walk");
    let acme = Graph { way: Ways::In, ..from("companies/acme-example", 1) };
    assert_eq!(
        t.walk("bob", &acme),
        ["1 meetings/kickoff mentions companies/acme-example", "1 people/alice-example works_at companies/acme-example", "1 people/bob-example board_member companies/acme-example"]
    );
    assert_eq!(t.walk("bob", &Graph { kind: Some("works_at".into()), ..acme.clone() }), ["1 people/alice-example works_at companies/acme-example"]);
    assert_eq!(
        t.walk("bob", &from("people/alice-example", 2)),
        [
            "1 people/alice-example works_at companies/acme-example",
            "1 people/alice-example attended meetings/kickoff",
            "1 people/alice-example mentions people/bob-example",
            "2 meetings/kickoff mentions companies/acme-example",
            "2 people/bob-example board_member companies/acme-example",
            "2 people/bob-example attended meetings/kickoff",
        ]
    );
    let both = t.walk("bob", &Graph { way: Ways::Both, ..from("meetings/kickoff", 1) });
    assert_eq!(both, ["1 meetings/kickoff mentions companies/acme-example", "1 people/alice-example attended meetings/kickoff", "1 people/bob-example attended meetings/kickoff"]);
    let pages = t.links("bob", &Ask::Graph(Graph { pages: true, ..from("people/bob-example", 1) })).rows;
    let pages: Vec<_> = pages.iter().map(|r| format!("{} {} {}", r["depth"], text(r, "slug"), r["links"].as_array().unwrap().len())).collect();
    assert_eq!(pages, ["0 people/bob-example 2", "1 companies/acme-example 0", "1 meetings/kickoff 1"]);
}

#[test]
fn nobody_hears_of_a_page_he_may_not_read() {
    let t = small("private");
    let private = "---\ntype: secretplan\ntitle: Acme Merger\nvisibility: private\ncompany: companies/acme-example\n---\n# Acme Merger\n\nTo buy [[companies/acme-example]], ask [[people/zoe-example]].\n";
    let before = ["bob", "nobody"].map(|who| everything(&t, who));
    t.write("team", "deals/acme-merger", private);
    t.write("alice", "notes/acme-idea", "---\ntype: idea\ntitle: Acme Idea\ndate: 2026-05-05\n---\n# Acme Idea\n\nSee [[team:companies/acme-example]].\n");
    // A page that says how others are related, and that only the owner reads.
    t.write("team", "companies/hidden-example", "---\ntype: company\nvisibility: private\nkey_people: [people/bob-example]\n---\n# Hidden Example\n");
    assert_eq!(["bob", "nobody"].map(|who| everything(&t, who)), before);

    let owner = t.to("olga", "companies/acme-example");
    assert!(owner.contains(&"deals/acme-merger mentions by -".to_owned()), "{owner:?}");
    assert_eq!(t.names("olga", "acme-merger"), ["deals/acme-merger"]);
    assert_eq!(t.names("local", "acme-merger"), ["deals/acme-merger"]);
    assert!(t.names("alice", "acme idea").contains(&"notes/acme-idea".to_owned()));
}
/// All that somebody hears about the pages of the small brain.
fn everything(t: &Test, who: &str) -> Vec<Told> {
    let mut out = Vec::new();
    for slug in ["companies/acme-example", "people/alice-example", "people/bob-example", "deals/acme-merger", "companies/hidden-example", "notes/acme-idea"] {
        for kind in [None, Some("secretplan"), Some("idea"), Some("deal")] {
            for by_page in [false, true] {
                out.push(t.links(who, &Ask::Backlinks(Backlinks { all: true, by_page, kind: kind.map(str::to_owned), ..to(slug) })));
            }
        }
        for pages in [false, true] {
            out.push(t.links(who, &Ask::Graph(Graph { way: Ways::Both, pages, ..from(slug, 5) })));
        }
    }
    for partial in ["acme", "acme-merger", "merger", "Hidden Example", "idea", "deals/acme-merger", "zoe"] {
        out.push(t.links(who, &Ask::Names { partial: partial.into() }));
    }
    out
}

#[test]
fn a_part_of_a_name_is_enough() {
    let t = small("names");
    assert_eq!(t.names("bob", "people/alice-example"), ["people/alice-example"]);
    assert_eq!(t.names("bob", "alice")[0], "people/alice-example");
    assert_eq!(t.names("bob", "Alise Exmple")[0], "people/alice-example");
    assert_eq!(t.names("bob", "kick"), ["meetings/kickoff"]);
    for none in ["", "  ", "zzzzzz", "🙂"] {
        assert_eq!(t.names("bob", none), [""; 0], "{none:?}");
    }
}

#[test]
fn what_cannot_be_asked_is_refused() {
    let t = small("refused");
    for limit in [0, 5001] {
        assert!(t.refused(&Ask::Backlinks(Backlinks { limit, ..to("x") })).starts_with("limit_out_of_range"));
    }
    for day in ["2026-02-30", "2026", "yesterday"] {
        assert!(t.refused(&Ask::Backlinks(Backlinks { as_of: Some(day.into()), ..to("x") })).starts_with("not_a_day"));
    }
    for depth in [0, 11] {
        assert!(t.refused(&Ask::Graph(from("x", depth))).starts_with("depth_out_of_range"));
    }
}

#[test]
fn everybody_can_ask_who_he_is() {
    let t = Test::new("whoami");
    let who = |who: &str| t.run(who, "whoami", &json!({}))["answer"].clone();
    assert_eq!(who("bob"), json!({ "member": "bob", "is_owner": false, "shared": true, "own_source": "bob", "owns": ["bob"], "write_source": "bob", "read_sources": ["bob", "team"] }));
    assert_eq!(who("olga"), json!({ "member": "olga", "is_owner": true, "shared": true, "own_source": "team", "owns": ["team"], "write_source": "team", "read_sources": ["alice", "bob", "team"] }));
    // The one that he can read, and nothing of the two that he can't.
    assert_eq!(who("nobody"), json!({ "member": null, "is_owner": false, "shared": true, "own_source": null, "owns": [], "write_source": "team", "read_sources": ["team"] }));
    // Once only the owner reads that one, nothing names it.
    t.set(&Change::PutSource(Source { id: "team".into(), owner_only: true, ..Source::default() }));
    assert_eq!(who("nobody")["read_sources"], json!([]));
    let said = t.run("nobody", "put_page", &json!({ "slug": "x", "content": "y", "request_id": "r" })).to_string();
    assert!(said.contains("refused") && !said.contains("team"), "{said}");
}
