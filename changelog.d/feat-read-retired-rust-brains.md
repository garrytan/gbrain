**You can export everything from a brain of the retired first Rust engine, without installing an old gbrain.**

### Added
- `bun scripts/recover-rust-brain.ts <brain.rust folder or backup> --to <new folder>` writes every record of such a brain as JSON, and its pages as Markdown that `gbrain import` accepts. It reads the brain's file directly, so it needs no old release and works on every platform. It never changes the old brain. It marks every exported page private, keeps deleted pages apart, and leaves tables of facts and takes to the JSON, so an import cannot bring back one that was withdrawn. Each page that had such a table says so at the top of its text. It exits with code 4 if anything could not be read ([guide](docs/guides/recover-old-rust-brain.md)).
