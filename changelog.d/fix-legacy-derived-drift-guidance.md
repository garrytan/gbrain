**Sync now explains why it cannot reconcile a tracked dream summary with no recorded file origin.**

### Fixed
- When a derived page and a Git file disagree but the page never recorded that file, GBrain asks you to keep both copies and review them with the source owner instead of suggesting a repair that will refuse. The hold stays in place. Thanks to @calebhicks for the report in [#11649](https://github.com/garrytan/gbrain/issues/11649) and @Masashi-Ono0611 for the separate [proposal](https://github.com/garrytan/gbrain/pull/11657) to adopt tracked files.
