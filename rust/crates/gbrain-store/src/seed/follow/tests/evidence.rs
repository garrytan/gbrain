//! Tests of the evidence rows a take delete takes with it: `synthesis_evidence` names its take by
//! two columns together, so deleting takes (A, 1) and (B, 2) must not take the evidence of (A, 2)
//! or (B, 1) with them.

use super::*;
use serde_json::json;

fn take(id: &str, page: &str, row_num: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("page_id", page),
        ("row_num", row_num),
        ("claim", "Widgets win"),
        ("kind", "bet"),
        ("holder", "people/alice-example"),
        ("weight", "0.8"),
        ("since_date", "2026-01"),
        ("active", "t"),
        ("created_at", "2026-01-05 00:00:00+00"),
        ("updated_at", "2026-01-06 00:00:00+00"),
    ])
}

fn evidence(take_page: &str, take_row: &str) -> SeedRow {
    row(&[
        ("synthesis_page_id", "9"),
        ("take_page_id", take_page),
        ("take_row_num", take_row),
        ("citation_index", "1"),
        ("created_at", "2026-05-06 07:08:09.5+00"),
    ])
}

/// Takes (7, 1), (7, 2), (9, 1) and (9, 2), ids 61 to 64 with sort bytes 1 to 4, each cited by a
/// synthesis page 9 evidence row with the sort byte of its take plus ten.
fn cited_takes() -> Store {
    let s = linked_pages();
    let takes = [
        take("61", "7", "1"),
        take("62", "7", "2"),
        take("63", "9", "1"),
        take("64", "9", "2"),
    ];
    let cites = [
        evidence("7", "1"),
        evidence("7", "2"),
        evidence("9", "1"),
        evidence("9", "2"),
    ];
    s.import_relation_with_digests(
        SEED,
        "takes",
        takes.to_vec(),
        &[dig(1), dig(2), dig(3), dig(4)],
    )
    .unwrap();
    s.import_relation_with_digests(
        SEED,
        "synthesis_evidence",
        cites.to_vec(),
        &[dig(11), dig(12), dig(13), dig(14)],
    )
    .unwrap();
    s
}

fn evidence_sorts(s: &Store) -> Vec<String> {
    let listed = s
        .relation_entries(SEED, "synthesis_evidence", None, None, 100)
        .unwrap();
    entry_sorts(&listed)
}

#[test]
fn deleting_takes_of_two_pages_takes_only_the_evidence_of_those_takes() {
    let s = cited_takes();
    assert_eq!(
        evidence_sorts(&s),
        [hex(&[11]), hex(&[12]), hex(&[13]), hex(&[14])]
    );
    // Takes (7, 1) and (9, 2) go together; (7, 2) and (9, 1) stay with their evidence.
    let r = s
        .replace_relation_rows(
            SEED,
            "takes",
            1,
            &[key(1, &[("id", "61")]), key(4, &[("id", "64")])],
            &[],
            &[],
        )
        .unwrap();
    assert_eq!(r.deleted, 2);
    assert_eq!(entries(&s, "takes"), 2);
    // The digest entries and the stored rows of the evidence agree: two of the four are left.
    assert_eq!(evidence_sorts(&s), [hex(&[12]), hex(&[13])]);
    // The stored rows agree: adding one again reports it is there (0 added) for a take that stays,
    // and fails for one whose take and evidence are gone.
    let cited = |page: u64, row_num: u64| {
        s.add_synthesis_evidence(&[crate::takes::EvidenceInput {
            synthesis_page_id: json!(9),
            take_page_id: json!(page),
            take_row_num: json!(row_num),
            citation_index: json!(1),
        }])
    };
    assert_eq!(cited(7, 2).unwrap(), 0);
    assert_eq!(cited(9, 1).unwrap(), 0);
    assert!(cited(7, 1).is_err());
    assert!(cited(9, 2).is_err());
}
