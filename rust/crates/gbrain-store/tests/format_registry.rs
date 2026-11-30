//! The store format registry (`rust/docs/store/format.md`) and the code agree, so two branches
//! cannot ship one format number: the second claim fails here or collides in the table.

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

/// The rows of the native line: every row but the `seeded` one, in table order.
fn native_rows() -> Vec<Row> {
    rows()
        .into_iter()
        .filter(|row| row.status != "seeded")
        .collect()
}

#[test]
fn the_registry_numbers_every_format_once_in_order() {
    let rows = rows();
    assert!(!rows.is_empty(), "the registry table is empty");
    for row in &rows {
        assert!(
            row.status == "shipped" || row.status == "reserved" || row.status == "seeded",
            "format {} has status {:?}; use shipped, reserved or seeded",
            row.format,
            row.status
        );
        assert!(
            !row.branch.is_empty(),
            "format {} names no branch",
            row.format
        );
    }
    // The native line runs 1, 2, 3, … with no gap; the seeded number sits apart from it.
    let native = native_rows();
    for (i, row) in native.iter().enumerate() {
        assert_eq!(
            row.format,
            i as u32 + 1,
            "native format numbers must be unique and run 1, 2, 3, … with no gap (the seeded row is the one exception)"
        );
        assert!(
            row.format < SEEDED_FORMAT_VERSION,
            "native format {} has reached the seeded-store number {SEEDED_FORMAT_VERSION}; \
             move the seeded number above the native line in format.rs and in the registry",
            row.format
        );
    }
}

#[test]
fn the_seeded_number_has_exactly_one_row_of_its_own() {
    let rows = rows();
    let seeded: Vec<u32> = rows
        .iter()
        .filter(|row| row.status == "seeded")
        .map(|row| row.format)
        .collect();
    assert_eq!(
        seeded,
        [SEEDED_FORMAT_VERSION],
        "the registry needs exactly one seeded row, and it must be SEEDED_FORMAT_VERSION ({SEEDED_FORMAT_VERSION})"
    );
    const {
        assert!(
            SEEDED_FORMAT_VERSION > FORMAT_VERSION,
            "the seeded number must be above the native FORMAT_VERSION"
        )
    };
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
    // The formats a build opens are the shipped rows, then the seeded number.
    let mut opened = shipped.clone();
    opened.push(SEEDED_FORMAT_VERSION);
    assert_eq!(
        opened, FORMAT_VERSIONS,
        "the shipped rows and the seeded row must be exactly FORMAT_VERSIONS"
    );
    for row in rows.iter().filter(|row| row.status == "reserved") {
        assert!(
            row.format > FORMAT_VERSION,
            "format {} is reserved but this build already ships format {FORMAT_VERSION}",
            row.format
        );
    }
}
