**The Rust engine now has a one-page plan that says why it exists, how we will know it worked and when to stop, plus a status page that shows how much of the engine works today and that CI keeps up to date.**

### Added
- A thesis page for the Rust engine with three measured user targets (fast start, many writers at once, small memory) and the conditions that stop the work.
- A generated status page that counts which engine operations the Rust engine serves, lists the ones that still refuse on common commands, and shows the latest eval result and open must-fix items. `bun run check:rust-engine-status` fails when the page is out of date.
