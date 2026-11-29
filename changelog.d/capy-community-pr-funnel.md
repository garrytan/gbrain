**Outside contributors can now see which areas take a small pull request quickly and which need an issue first, and small fixes we take aim to land within 48 hours.**

### Changed
- CONTRIBUTING.md lists the open areas (documentation, CLI output and error messages, bug fixes with a failing test, importers and adapters, deployment recipes, localization) and the issue-first areas (Rust engine, auth and access, schema migrations, CI and release, large changes), with a small-fix checklist and the `community-open`, `small-fix` and `internal-core` labels.
- Small fixes we take get the `small-fix` label and a target of landing within 48 hours, replacing the old limit of one a day. The automatic comment on outside pull requests says the same and links the open areas.
- The pull request template opens with a checklist for outside contributors and no longer asks for a version in the title.
- The release guide no longer tells maintainers to trial-merge open outside pull requests when auditing a batch, since that runs their code.
