### Fixed

- Preserved atom privacy labels, trust guard tiers, access lists, lineage, and editorial metadata across repeated unmanaged and managed atom extraction runs, including canonical no-ops, legacy unclassified atoms, and relocated transcript roots (GST-6951).
- Stopped atom extraction from overwriting curated owner atoms or reviving soft-deleted user atoms while skipping only the deleted atom so sibling atoms from the same source still extract cleanly (GST-6951).
