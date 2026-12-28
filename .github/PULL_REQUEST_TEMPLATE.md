<!-- Title: what changed for someone using gbrain, in plain words, with an issue number at the end if there is one, e.g. "Import stops skipping files with spaces in their names (#123)". No version number: releases add it. -->

## Outside contributor? Start here

<!--
Delete this section if you're a maintainer. Full guide:
https://github.com/garrytan/gbrain/blob/master/CONTRIBUTING.md#welcome-prs
-->

**How outside PRs work:** Responsiveness is open; the code supply chain is closed. Outside PRs are warmly welcomed as high-signal bug reports, repros, and reference implementations—not direct merges. After our checks, a small fix (at most 50 changed lines of ordinary GBrain source, plus the test) may be used as written: we copy the reviewed lines onto our own branch, name the author (`Contributed by @handle`, `Co-Authored-By:` trailer, and `CHANGELOG.md`), and run our own tests. Larger fixes—and any change touching sign-in and access, release and CI, dependencies, build and package settings, install and update code, scripts, files that instruct agents, generated or binary files, or anything that starts a program, contacts a network, reads keys, or decodes hidden text—are still rebuilt by us on `master` with full credit. Either way, this PR itself is closed, not merged, with a link to the verified commit (reporting `master` landing separately from prerelease, verified release attestation, and `stable` promotion).

Before filing or sending a fix, follow [Reporting and fixing GBrain bugs with a coding agent](https://github.com/garrytan/gbrain/blob/master/docs/guides/reporting-bugs-with-an-agent.md). Also include:

- [ ] Version where you saw the problem (`gbrain version`):
- [ ] Linked issue (open an issue first for `rust-next/` and storage engines, auth/access/privacy, schema migrations, `.github/`/release/install, dependencies, or large changes): #
- [ ] Uses generic placeholders (`alice-example`, `acme-example`, `fund-a`) with no real personal data, secrets, or private names.

## What

<!-- One paragraph: the user-visible behavior change and the issue it fixes. -->

## Why

<!-- The failure mode this closes. Link the issue. -->

## Verification

<!--
If any message/doc this PR adds tells the user to run a command to verify
something, paste the output of that verification against a system in the
BROKEN state (the #3697 class: remediation text that lies). Otherwise delete.
-->

## Tests

<!-- Test files touched/added, and the local run result (redirect to a file, check the exit code — never pipe through tail). -->
