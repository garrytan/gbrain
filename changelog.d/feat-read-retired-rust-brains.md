**You can export everything from a brain of the retired first Rust engine, without installing an old gbrain.**

### Added
- `bun scripts/recover-rust-brain.ts <brain.rust folder or backup> --to <new folder>` writes every record of such a brain as JSON, and its pages as Markdown that `gbrain import` accepts. It reads the brain's file directly, so it needs no old release and works on every platform. It never changes the old brain. It keeps private, deleted and withdrawn records apart, and treats a page as private unless the brain proves others could read it. It exits with code 4 if anything could not be read ([guide](docs/guides/recover-old-rust-brain.md)).
