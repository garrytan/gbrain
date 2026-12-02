**With the Rust shadow engine on, the shadow copy no longer shows rows an owner-only mark protects, and an older gbrain build refuses a shadow store it cannot read safely.**

<!-- behavior-change: shadow_store_format_19_owner_only -->

### Fixed
- With shadow on, a write that invalidated the whole owner-only marks table could leave the shadow copy showing a row whose mark the copy had not read yet, including a row the copy stored after that write. The copy now hides every page, fact, take and timeline entry until a pass has read every mark again.
- With shadow on, an older follower could clear a page mark from the shadow store, and this build then read that store as if the mark were never set. Such a store is now refused until it is seeded again with `gbrain engine shadow reseed`.
- A native Rust brain that gbrain v0.60.789.0 already opened is now checked again for owner-only history on its next open, instead of being trusted as checked. It is held when a source is owner-only, or when it holds pages or facts that no seed made, because that build could leave a formerly owner-only source open without the hold.
- A shadow child now refuses a Rust store that is empty (`store_unseeded`), that belongs to another seed (`store_seed_mismatch`), or whose seed it cannot check (`store_unverified`), instead of serving reads from it. A shadow child that joins a store another process already owns now waits instead of comparing reads through it.
- A partly finished shadow seed resumes after the upgrade, a backup of a shadow store made before the upgrade restores, and a seed written inside a transaction or copied by a snapshot keeps its store format file in step.

### Changed
- A shadow store this build seeds or writes to now carries store format 19. This change does not move native Rust brains, which stay on the native store format. A gbrain build without format 19, including the release before this one, refuses a format 19 store (`format_unknown`) instead of reading it without its owner-only marks. Its `gbrain engine shadow reseed` cannot retire that store (`store_unreadable`), so going back takes these steps: `gbrain engine shadow stop`, install the older build, move `store/` and `seed.json` out of `<gbrain home>/shadow/<brain>/` by hand, then `gbrain engine shadow seed` and `gbrain engine shadow start` on the older build. Upgrading to this build does not need a reseed. A seeded store moves to format 19 on its next writable open.
- The shadow adapter fingerprint now covers the changed store files, so a follower built before this fix is not mistaken for this one. Because the fingerprint and the addon digest change, every shadow evidence count starts over with this build.
