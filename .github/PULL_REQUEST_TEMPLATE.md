<!-- Title: what changed for someone using gbrain, in plain words, with an issue number at the end if there is one, e.g. "Import stops skipping files with spaces in their names (#123)". No version number: releases add it. -->

## Outside contributor? Start here

<!--
Delete this section if you're a maintainer. Full guide:
https://github.com/garrytan/gbrain/blob/master/CONTRIBUTING.md#welcome-prs
-->

**How outside PRs work:** Responsiveness is open; the code supply chain is closed. External PRs are warmly welcomed as high-signal reference implementations, repros, and design proposals—not direct merges. Accepted code fixes are re-implemented and verified internally through our full test, evaluation, security, and signed-release pipeline with full contributor credit (`Contributed by @handle`, `Co-Authored-By:` trailer, and `CHANGELOG.md`), and this PR is closed cleanly with a link to the verified fix. Direct external merges are limited to narrowly scoped, mechanically verified typo or human-readable documentation fixes (never Markdown that agents load, such as `SKILL.md`, `AGENTS.md`, `CLAUDE.md`, or prompts) or explicitly trusted maintainers.

To help us triage and rebuild your contribution quickly:

- [ ] Describes what goes wrong for someone using gbrain (1–2 sentences).
- [ ] Includes a minimal repro or failing test on current `master` (or before/after output for docs or CLI wording).
- [ ] Version where you saw the problem (`gbrain version`):
- [ ] Linked issue (open an issue first for `rust/` and storage engines, auth/access/privacy, schema migrations, `.github/`/release/install, dependencies, or large changes): #
- [ ] Uses generic placeholders (`alice-example`, `acme-example`, `fund-a`) with no real personal data, secrets, or private names.

## What

<!-- One paragraph: the user-visible behavior change and the issue it fixes. -->

## Why

<!-- The failure mode this closes. Link the issue. -->

## Discrimination test (required for every fix — #3665)

<!--
A fix's test is only worth anything if it FAILS without the fix. Fill in the
one-line result of actually checking that. The helper does it in one command:

    bash scripts/check-test-discriminates.sh <test-file> <source-file> [...]

It reverts the source file(s) to the pre-fix state, runs the test file,
requires >=1 executed test to FAIL (a crash/missing-file non-zero exit does
not count — see the script's exit-code contract), restores, and prints the
line below for you. Tests that pass both ways are worse than no test: they
inflate reviewer confidence, cost CI time forever, and keep passing after a
future refactor breaks the behavior.

Delete this section ONLY for pure-docs / pure-refactor PRs with no behavior
change to pin.
-->

Discrimination test: reverted `<source file(s)>` to `<ref>`, ran `<test file>` → `N pass / M fail`. Restored → all pass.

## Verification

<!--
If any message/doc this PR adds tells the user to run a command to verify
something, paste the output of that verification against a system in the
BROKEN state (the #3697 class: remediation text that lies). Otherwise delete.
-->

## Tests

<!-- Test files touched/added, and the local run result (redirect to a file, check the exit code — never pipe through tail). -->
