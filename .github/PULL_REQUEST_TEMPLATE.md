<!-- Title: what changed for someone using gbrain, in plain words, with an issue number at the end if there is one, e.g. "Import stops skipping files with spaces in their names (#123)". No version number: releases add it. -->

## Outside contributor? Start here

<!--
Delete this section if you're a maintainer. Which areas are open, and what
happens after you open this: https://github.com/garrytan/gbrain/blob/master/CONTRIBUTING.md#welcome-prs
-->

- [ ] It's in an open area: documentation, CLI output and error messages, a bug fix with a failing test, an importer, exporter, collector or enrichment adapter, a Docker or deployment recipe, or a localization or Unicode fix.
- [ ] It changes about 40 lines or fewer, not counting tests. (That's what the 48-hour small-fix target covers. Larger is fine; it takes longer.)
- [ ] It stays out of the maintainer-only areas: `rust/` and storage engines, auth, access and privacy, schema migrations, `.github/` and release or install scripts, dependencies. If it doesn't, link the issue where we agreed on it: #
- [ ] It adds no dependency and changes no default, setting or database schema.
- [ ] Version you saw the problem on (`gbrain version`):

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
