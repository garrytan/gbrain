**The Rust shadow store now keeps owner-only global marks and the owner-only "held" flag, so a swap check can no longer pass on a brain the primary treats as owner-only.**

### Fixed
- The shadow seed and follow dropped every global owner-only mark (`unguarded`, `row_security` or an unknown name), so the Rust store could not tell that the primary reads owner-only lineage as closed. The store now keeps them and removes them when the primary does, and reads that depend on them refuse by name (`owner_only_closed`) instead of answering.
- The owner-only "held" flag stays on for good in the primary, but the Rust store worked it out from what it currently held, so it could turn off after an owner-only source was switched to open or removed. The store now keeps a permanent held record wherever the primary sets the flag (a source with an owner-only setting, a mark), and the seed copies the primary's flag when it is set, including when no mark or owner-only source remains to show it. The shadow replay copy does the same.

### Upgrade note
- A shadow store seeded by an earlier build has no record of what it dropped, so it reports owner-only state as closed and held until you reseed it. Reads that depend on that state refuse in the meantime; page reads are not affected. Reseed with `gbrain engine shadow stop --delete`, then `gbrain engine shadow seed`.
- This build moves the shadow adapter version, so it opens a new evidence epoch and the swap check's counts start again from zero. Restart every gbrain process after upgrading, or shadow counts restart.
