**Archived sources no longer break mention resolution or meeting timelines, OpenClaw compaction skips already-banked turns, and bundled host apps have a new setup guide.**

### Fixed
- Mention gazetteer builds and cross-source meeting timeline fan-out now skip archived sources so duplicate entity names in archived sources cannot trigger recurring maintenance refusals (Fixes #11441, supersedes #11442, contributed by @salmad and @Masashi-Ono0611).
- OpenClaw compaction now drops leading turns already banked in earlier segments of the same session and skips pure repeats so Dream synthesizes each turn once (Fixes #10883, supersedes #10884, contributed by @PropFunderBrett and @Masashi-Ono0611).

### Added
- Added `docs/guides/inside-an-app.md` and linked it in `llms.txt` as a checklist for apps that ship a pinned gbrain and supervise `gbrain serve` (Supersedes #10861, contributed by @rokas-tarasevicius).
