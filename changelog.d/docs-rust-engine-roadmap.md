<!-- readme-edit: Add plain-English Rust engine status and public Rust roadmap link -->
**Added a public Rust engine roadmap and updated repository documentation to clarify that PostgreSQL and PGLite remain supported while standalone Rust development continues in `rust-next/`.**

### Documentation
- Added `docs/architecture/rust-roadmap.md` as the canonical public Rust roadmap distinguishing the legacy experimental `rust/` Node-API addon, the permanently shelved PostgreSQL Rust accelerator, and the active standalone `rust-next/` engine, with live milestone links, reproducible benchmark scopes, safety guarantees, and contribution pointers.
- Added plain-English storage engine framing and a prominent roadmap link to `README.md`, wired the roadmap into `docs/README.md` and `scripts/llms-config.ts`, and regenerated `llms.txt` and `llms-full.txt`.
- Cross-linked `rust/README.md`, `rust-next/README.md`, and `CONTRIBUTING.md`, and removed internal ticket and approval jargon from `rust-next/README.md`.
- Added a dated 2026-12-17 superseding status banner to `docs/research/2026-12-15-agent-native-rust-design.md` while preserving the original historical text intact below, and updated `docs/research/README.md`.
