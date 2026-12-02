**A Rust-engine brain seeded from Postgres now keeps every number in frontmatter and other JSON fields exactly as Postgres stored it.**

### Fixed
- The Rust shadow seed read JSON columns through a parser that rounded numbers, so `1.50` became `1.5`, a 20-digit integer lost its last digits, and `1e2` in raw data was stored as `100.0`. The seed now keeps the number text Postgres stored, so a purge for a version that holds such a number finds it, export byte counts match Postgres, and text searches see the same digits.
- The kept digits survive page updates, partial metadata and config merges, reopens and reverts. A reverted page whose only change is a kept digit gets a new revision, and a change of scale only (`1.00` to `1`) does not.
- A lower-trust write that changes only a kept digit now lowers the page's trust tier, as any other content change does.
- An atom whose origin slug is a kept integer is now hidden when that origin page is private, as the doctor already reported.
- Numbers that pass through JavaScript (the Rust addon boundary and TypeScript callers) still round to the nearest double, as before.
