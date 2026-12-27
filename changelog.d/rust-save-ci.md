**The workflow of the opt-in Rust engine also saves, embeds and moves pages through `gbrain` with the built program, cuts the power and fills the disk.**

### Tests

- `test/rust-next-save-engine.test.ts`, `test/rust-next-embed-engine.test.ts` and `test/rust-next-move-engine.test.ts` save, edit, delete, restore, find by meaning and move pages with the real engine. `Rust Next Engine` runs them on every change to the engine and fails if one of them runs no test.
- The same workflow runs the engine's power cut and full disk tests on Linux.
- `gbrain-git`'s test of kills at every step no longer fails when Git tidies up in the background while the test copies its repository.

<!-- public-surface: no-behavior-change: only tests and a workflow -->
