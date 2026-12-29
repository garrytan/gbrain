**A fact that moves to its page keeps the record of who wrote it.**

### Fixed

- **Moving a fact no longer erases where it came from.** A fact about someone who has no page yet waits on `memory/unattributed` and moves once the page exists. When it had been saved under a bare name, the move also emptied its origin record and set its trust level to `unknown`. Now it keeps both. The fact's text was never changed. Facts moved before this version stay as they are. Reported by @Kkkkkuro. (#10671)
- **`gbrain doctor` recommends a command that finds these facts.** For facts in a page's Facts table, `unlinked_facts` recommended `gbrain facts relink --dry-run`, which skips them. It now points to `gbrain extraction-pending`, which lists each fact with the command that links it. (#10671)
