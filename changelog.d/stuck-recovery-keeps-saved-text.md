**When someone edits a page's file while GBrain is saving it, GBrain's own text is no longer lost.**

### Fixed
- If a page's file is edited outside GBrain in the middle of a save, the save gets stuck and `gbrain repair stuck-recovery` asks which version to keep. With `--keep disk`, the edit stayed and the text GBrain was saving was dropped: it was in neither the page, Git nor the repair's backup, and nobody was told. The repair now keeps that text in its backup directory (`write.md`, and the whole request in `write.json`) and says where it is. The preview shows the path too, so you can read both versions before you choose. The same goes for `--keep prior` when the save had already failed.

A save that GBrain already dropped this way may still be in the brain's write journal for up to 30 days (`persistence.receipt_retention_days`).
