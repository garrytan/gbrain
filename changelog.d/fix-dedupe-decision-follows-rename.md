---
important: data-loss
---
<!-- behavior-change: dedupe_decision_follows_rename_13325 -->
**A decision that two pages are the same person, or different people, now survives a rename.**

### Fixed

- `gbrain dedupe reject`, `confirm` and `decide` keep counting after a page is renamed. Before, two people you had marked as different were merged or linked again, and a page you had confirmed dropped out of its group. (#13325)
- A new page that takes the freed name is judged on its own, also after the renamed page was purged. Deciding about it keeps the older decision, which used to be written over because both had the same id, and the two people don't end up in one identity. (#13325)
- A contact renamed in Google Contacts or Apple Contacts keeps the decision you made about it. (#13325)
- Two decisions recorded at the same moment are both kept. (#13325)
- Decisions made before this version count again after the upgrade. When you decided twice about the same pages under different names, your newest decision counts, and it always beats an automatic link: the next sync, or `gbrain dedupe reconcile`, takes such links back. Pages that were merged again stay merged until you take that back: `gbrain dedupe sample --class C7 --since 90d` lists them, each with its `gbrain dedupe reject` command.

Contributed by @DaCal90.
