**Code reviewers of GBrain no longer report what users store in their own brain.**

### Changed
- For contributors: gstack now tells both code readers of a GBrain pull request that a missed password in someone's own notes, a spending cap that didn't stop or a missing warning about something harmless isn't a finding. They still report lost data, access to other people's pages, GBrain's own keys, intrusion, wrong answers, broken upgrades and paying twice. To undo it, delete the `readers` line in `.gstack/ship-policy.json`.
