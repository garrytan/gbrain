**Personal brains with world chat facts can now opt into creating a world person page with `gbrain people promote --visibility world`.**

### Added
- Added opt-in `--visibility world` to `gbrain people promote` in create mode for same-source personal brains when every selected fact is already `world` and comes from non-private conversations (Refs #10842, contributed by @cyburke).
- Default `gbrain people promote` behavior stays private and database-only, and preview/apply and pending-receipt resume re-verify brain audience, member count, source flags, fact visibility, and conversation privacy so stale previews cannot widen visibility.
