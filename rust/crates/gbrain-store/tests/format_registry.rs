//! The store format registry (`rust/docs/store/format.md`) and the code agree, so two branches
//! cannot ship one format number: the second claim fails here or collides in the table.

use gbrain_store::format::OLDER_SEEDED_FORMATS;
use gbrain_store::{FORMAT_VERSION, FORMAT_VERSIONS, SEEDED_FORMAT_VERSION};

const REGISTRY: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../docs/store/format.md"
));

struct Row {
    format: u32,
    status: String,
    branch: String,
}

/// The rows of the registry table: the table whose header starts `| Format | Status |`.
fn rows() -> Vec<Row> {
    let mut lines = REGISTRY
        .lines()
        .skip_while(|line| !line.starts_with("| Format | Status |"));
    let header: Vec<String> = cells(lines.next().expect("format.md has no registry table"));
    let col = |name: &str| {
        header
            .iter()
            .position(|cell| cell == name)
            .unwrap_or_else(|| panic!("the registry table has no {name:?} column"))
    };
    let (format, status, branch) = (col("Format"), col("Status"), col("Branch and commit"));
    let separator = lines
        .next()
        .expect("the registry table has no separator row");
    assert!(
        separator.starts_with("|---"),
        "the registry header is not followed by |---|"
    );
    lines
        .take_while(|line| line.starts_with('|'))
        .map(|line| {
            let cells = cells(line);
            assert_eq!(
                cells.len(),
                header.len(),
                "registry row has the wrong column count: {line}"
            );
            Row {
                format: cells[format]
                    .parse()
                    .unwrap_or_else(|_| panic!("registry format is not a number: {line}")),
                status: cells[status].clone(),
                branch: cells[branch].clone(),
            }
        })
        .collect()
}

fn cells(line: &str) -> Vec<String> {
    line.trim()
        .trim_matches('|')
        .split('|')
        .map(|cell| cell.trim().to_string())
        .collect()
}

#[test]
fn the_registry_numbers_every_format_once_in_order() {
    let rows = rows();
    assert!(!rows.is_empty(), "the registry table is empty");
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(
            row.format,
            i as u32 + 1,
            "format numbers must be unique and run 1, 2, 3, … with no gap"
        );
        assert!(
            row.status == "shipped"
                || row.status == "reserved"
                || row.status == "allotted"
                || row.status == "seeded"
                || row.status == "seeded-older",
            "format {} has status {:?}; use shipped, reserved, allotted (a number the trunk holds for another branch), seeded or seeded-older (an earlier seeded number this build only upgrades)",
            row.format,
            row.status
        );
        assert!(
            !row.branch.is_empty(),
            "format {} names no branch",
            row.format
        );
    }
}

/// 28 is the seeded-store number: one `seeded` row, and the native line never takes it. A build of the native line
/// that listed it would open a seeded store without enforcing its required metadata. Historical seeded numbers
/// 19, 26 and 27 remain `seeded-older`; missing fingerprint context refuses use instead of guessing text rules.
#[test]
fn the_seeded_number_has_exactly_one_row_of_its_own() {
    let rows = rows();
    let with = |status: &str| -> Vec<u32> {
        rows.iter()
            .filter(|row| row.status == status)
            .map(|row| row.format)
            .collect()
    };
    assert_eq!(
        with("seeded"),
        [SEEDED_FORMAT_VERSION],
        "the registry needs exactly one seeded row, and it must be SEEDED_FORMAT_VERSION ({SEEDED_FORMAT_VERSION})"
    );
    assert_eq!(SEEDED_FORMAT_VERSION, 28, "the seeded-store number is 28");
    assert_ne!(
        FORMAT_VERSION, SEEDED_FORMAT_VERSION,
        "the native line must never take the seeded-store number"
    );
    let older: Vec<u32> = OLDER_SEEDED_FORMATS.iter().map(|(s, _)| *s).collect();
    assert_eq!(
        with("seeded-older"),
        older,
        "every older seeded number this build upgrades has a seeded-older row"
    );
    assert!(
        REGISTRY.contains(
            "Seeded shadow stores only; never add 28 to a native `FORMAT_VERSIONS` list."
        ),
        "the seeded row must say that 28 never joins a native FORMAT_VERSIONS list"
    );
}

#[test]
fn format_version_is_the_last_shipped_row() {
    let rows = rows();
    let shipped: Vec<u32> = rows
        .iter()
        .filter(|row| row.status == "shipped")
        .map(|row| row.format)
        .collect();
    assert_eq!(
        shipped.last(),
        Some(&FORMAT_VERSION),
        "FORMAT_VERSION is {FORMAT_VERSION}; add or mark its row shipped in rust/docs/store/format.md"
    );
    // The formats a build opens are the shipped rows and the seeded row, in order.
    let opened: Vec<u32> = rows
        .iter()
        .filter(|row| {
            row.status == "shipped" || row.status == "seeded" || row.status == "seeded-older"
        })
        .map(|row| row.format)
        .collect();
    assert_eq!(
        opened, FORMAT_VERSIONS,
        "the shipped rows and the seeded rows must be exactly FORMAT_VERSIONS"
    );
    for row in rows.iter().filter(|row| row.status == "reserved") {
        assert!(
            row.format > FORMAT_VERSION,
            "format {} is reserved but this build already ships format {FORMAT_VERSION}",
            row.format
        );
    }
}
