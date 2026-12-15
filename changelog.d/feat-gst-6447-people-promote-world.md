**Personal brains with world chat facts can now opt into creating a world person page with `gbrain people promote --visibility world`.**

### Added
- Added opt-in `--visibility world` to `gbrain people promote` in create mode on single-owner personal brains when every selected fact is already `world` and comes from live, non-private, non-restricted conversations (Refs #10842, contributed by @cyburke).
- Default `gbrain people promote` behavior stays private and database-only, and preview, apply, and pending-receipt resume reuse canonical personal-brain, privacy-lineage, and owner-only checks with unified rollback of any newly created `world` page on refusal.
