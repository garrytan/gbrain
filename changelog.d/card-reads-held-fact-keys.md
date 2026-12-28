**Entity cards and context packs are faster again when an entity's facts sit under only some of its names.**

### Fixed
- A card asked for saved facts under every name an entity's facts may be filed under, including file names such as `alice-example.md`, one long query each. It now first asks which of those names hold a fact, and reads only those. The cards hold the same facts as before.
