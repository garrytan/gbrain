---
important: data-loss
---
<!-- behavior-change: phantom_redirect_residue_protection_13009 -->
**The automatic purge keeps pages that an earlier nightly merge deleted while they still held data.**

### Fixed
- Earlier versions merged a top-level page into another page at night and moved only its facts and links. Attachments, raw data, takes, tags, identities, access rules and other records stayed on the deleted page and were erased with it after 72 hours. The automatic purge now keeps such a page (`phantom_redirect_residue_unreviewed`), also when the data arrives while the purge runs. Empty merged pages, pages you deleted yourself and `gbrain pages purge-deleted --yes` work as before. Reported by @DaCal90 and @Masashi-Ono0611 (#12737, #13009; supersedes #12752 and #13024).
- Purging a merged page no longer removes the facts that the merge had moved to the other page. If a fact can't be kept that way, the preview and the confirmation name the page that would lose it.
- [The troubleshooting guide](docs/guides/troubleshooting.md#phantom-redirect-residue) shows how to find and restore these pages, and which records can only come back from a backup.
- Two cases from before the upgrade stay as they were on unmanaged brains: (1) a merged page without facts that was merged into the same page more than once isn't kept past retention, and (2) a fact moved by a second or later merge can still be removed at purge if the page was rewritten without it within 72 hours.
