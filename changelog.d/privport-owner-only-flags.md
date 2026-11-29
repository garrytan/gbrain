**The Rust shadow store now keeps owner-only global marks and the owner-only "held" flag, so a swap check can no longer pass on a brain the primary treats as owner-only.**

### Fixed
- The shadow seed and follow dropped every global owner-only mark (`unguarded`, `row_security` or an unknown name), so the Rust store could not tell that the primary reads owner-only lineage as closed. The store now keeps them and removes them when the primary does, and reads that depend on them refuse by name (`owner_only_closed`) instead of answering.
- The owner-only "held" flag stays on for good in the primary, but the Rust store worked it out from what it currently held, so it could turn off after an owner-only source was switched to open or removed. The store now keeps a permanent held record: the seed copies it from the primary's flag before it copies any row, the follow writes it wherever the primary's trigger would, a whole source config replacement keeps it, and a full reconcile repairs a store that missed it. A restored source the primary never flagged no longer holds the store. The shadow replay copy does the same.
- Under a global owner-only mark, keyword and title search could return a concept or question that the primary hides. Every concept and question now counts as owner-only lineage while such a mark stands, as in the primary.
- A reconcile whose login cannot read every owner-only mark no longer erases the marks it cannot see; the pass reports `owner_only_marks_unreadable` and is not verified.
- A seed with an addon that cannot copy the held flag now refuses before it copies any row.

### Upgrade note
- A shadow store seeded by an earlier build has no record of what it dropped, so it reports owner-only state as closed and held, and hides every concept and question under the owner-only rule, until you reseed it. Other page reads are not affected. Reseed with `gbrain engine shadow stop --delete`, then `gbrain engine shadow seed`.
- This build moves the shadow adapter version, so it opens a new evidence epoch and the swap check's counts start again from zero. Restart every gbrain process after upgrading, or shadow counts restart.
