**`gbrain doctor --priority p0` reports only the checks that mean a security, privacy, data-loss or outage problem, so a monitor can page on them without the long list of cleanup warnings a mature brain collects.**

### Added
- Every doctor check now has a priority, `p0` or `hygiene`, shown as `priority` on each check in `--json`, and every report carries `priority_counts` (`p0_failures`, `p0_warnings`, `p0_unknown` and the same three for hygiene). The text report lists the p0 checks that did not pass under `P0 alerts` before the full list, and adds one `Priority` line under the scores.
- `gbrain doctor --priority p0|hygiene|all` (default `all`, which is unchanged). A p0 run skips the checks that cannot report a p0 problem, reports only p0 checks (and a failed `connection`), and exits 1 only on a p0 failure. It combines with `--tier`, for example `gbrain doctor --tier quick --priority p0 --json`; on the quick tier, p0 checks with no recent result count as unknown instead of disappearing. A thin client refuses the filter and points at the brain host.

### Fixed
- The `privacy_label_ignored` check no longer warns on a value that says the opposite of private (`unrestricted`, `non-confidential`, `not private`) or only contains a private word (`secretary`), and now warns on plainly private values it missed (`sensitive`, `classified`, `privileged`, `medical`, `PII`, `do not share`, `owner-only`), including plurals and joined words (`trade secrets`, `privateNotes`).
- With `visibility.honor_aliases` off, reads treat `access: private` as no label at all; the check now reports those pages instead of staying quiet.
- On a brain with no git repository the check no longer says the label fails to keep pages out of git.
- The check now counts an event page that has no `captured_via`, and a private-sounding value that is not among the 50 most frequent values still warns.
