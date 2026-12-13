# Serializer routing and float-roundtrip side branch

## Commits and holds

- Red test-only: 52db467e394e9c87990d13018cbc02f9c41adafb.
- Test method correction: df3b4fda99d5c23bd4813aadcbfd88f0f3af59bf.
- Routing fix: 1805a1fde144a6981fd668f8c829ff3f4132f461, plain.rs plus visibility-only Exact::kept.
- Reopen-only tests: 633e8c4f0e61674b37818bd5c0d6304ec2170b68 (rawvalue branch head).
- Float side branch from routing fix, not merged: test-only 97fde6364cf67007cad9a9b3040891cc2aa06a8b; feature fd1b9af1c812b481a4b362d6dd4553f0c4a37dd0.

No review ran here. No PR, master merge, batch3 integration or frozen branch movement.

## Routing proof

Nine float cases (inline, shell, flip x reserved string MAX, reserved key MAX, reserved string fractions): corrected red 0/9; frozen 61c3dabfd3 3/6; routing fix 6/3; reverted routing 0/9. The remaining three failures are existing decimal/wide-float drift, left red and unpinned. Routing full edge-inputs 42/1, segmented-body 73/2; tsc and regen-all rc0. Plain native tests 2/0 before the routing build.

The raw branch now requires Exact kept text AND an actual reserved object key, recursively; string values do not select it. Without kept digits it uses ordinary map serialization. Exact::kept visibility only changed.

## Reopen proof

Both original RawValue cases now use real file-backed PGLite (not no-op in-memory reconnect), reconnect Postgres and Rust, and compare stored outline/frontmatter plus 4 MiB/4 MiB+1 errors again. Original parent 61c3dabfd3 with these tests: 0/2. Existing fix 9ccf784688 (addon) with these tests: 2/0. Passing test commit 633e8c4f0e61674b37818bd5c0d6304ec2170b68. Full routing/side parity also runs these cases.

## Old-bug checks

At 61c3dabfd3 without reserved string, putPage/getPage 123456789.12345679 returns 123456789.1234568 on Rust: parity 0/1. Postgres expanded MAX text (17976931348623157 plus 292 zeros, with price 1.50) fails import as invalid_argument; Exact<Map>::deserialize independently returns number out of range. Native read-only probe 1/0 asserts both errors. Both old bugs; no fix on routing branch.

## Float-roundtrip proof and gates

Native float filter red 4/2 (two new tests fail); full feature-on library 1798/0, 5 ignored; page_body integration18/0. New ordinary float reopen parity red0/2; feature-on full edge43/0 and segmented77/0 (Rust76 equal, one existing typed refusal). Feature off again native4/2 and ordinary reopen0/2. Restored Cargo.toml, clean worktree. tsc and regen-all rc0. Cargo.lock unchanged. No dependency version change.

## Speed and Exact helpers

Isolated release-mode serde_json 1.0.157 frontmatter-heavy parsing benchmark: 512 records per document; seven samples of100 parses, three alternating before/after runs (21 samples each). Median before40.565387ms; after46.096554ms: +13.6352% elapsed parse cost. Microbenchmark only; NOT end-to-end getPage latency. Source is a fixed ordinary-frontmatter JSON document with decimals, wide floats, Unicode and nested arrays. Release binaries use identical preserve_order/raw_value features apart from float_roundtrip.

rereads_as_itself changes from false to true for both 29149138723805094000 and123456789.12345679. Before, parsing moves each by one ULP; after, bit patterns survive. reread() similarly renders original digits instead of29149138723805100000 /123456789.1234568. Thus Exact may keep less compensating text for formerly drifting numbers; exact scale1.50 and integers beyond f64 remain protected. Existing full library passes. No helper algorithm changed.

## Inventory

part8-owned-json-paths.md records static routes and gaps. Plain covers11 page_body fields plus shared PageRecord.frontmatter; reserved-key parity explicitly covers outline/frontmatter. Candidate uncovered families include jobs JSON, repair/checkpoint source records, eval catalog generic Value reads and link/temporal generic records. The latter needs concrete field-shape confirmation before declaring arbitrary JSON exposure. The inventory is NOT proof of exhaustive transitive coverage. No gap fixed.

## Losses

Initial shell test declarations overclaimed flip-only methods. Conditional repair then violated coverage scanner's inline-array rule; split registrations correct it without weakening assertions. Initial reopen helper reinitialized existing Postgres schema after config reset and hit unknown embedding model; corrected to reuse its initialized schema. Initial native maximum probe had wrong Vec type, then wrong seed id; corrected probes reach actual numeric decode. Native float tests initially missed OpenOptions qualification; corrected. Build succeeded but an initial copy used wrong debug addon path; copied canonical release addon instead. Earlier logs remain, with final named logs superseding invalid setup results.


## Final supplementary gates

Restored routing native seed tests15/0 and plain tests2/0. PCE alone on separate fresh databases gbrain_test_p8routingpce and gbrain_test_p8floatrtpce:20/0 each. Initial guessed PCE filename matched no files (0/0, rc1); it is invalid evidence, retained as a loss. Correct file persistence-contextual-embedding.test.ts produced the two final20/0 runs. Both product worktrees clean and both Cargo.lock files unchanged.
