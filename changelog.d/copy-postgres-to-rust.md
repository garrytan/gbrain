**`gbrain engine copy` copies a whole Postgres brain into the opt-in Rust engine, and proves row by row that nothing is missing.**

### Added
- `gbrain engine copy --to <folder>` reads a Postgres brain, changes nothing in it, and writes all of it into a new folder of the opt-in Rust engine. Afterwards it compares both sides, private marks first, and ends with an error if any row differs. If it is stopped, the same command goes on. **The copy can only be searched**, not opened by name or changed, so it is not a moved brain: keep the Postgres brain. What the engine can't hold yet is named before anything is written, and left out only if you say so with `--leave-out`. A brain with pages that only certain people may read is refused. Guide: [Copy a Postgres brain into the new Rust engine](docs/guides/copy-to-rust-engine.md).
- `gbrain engine compare --to <folder>` does the comparison alone.
