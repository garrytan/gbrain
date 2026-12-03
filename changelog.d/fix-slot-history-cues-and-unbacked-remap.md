**Temporal history queries now recognize natural leadership and supplier verb phrasings, stop promoting unrelated facts on directory-prefixed entities, broaden role and correction change cues, and keep unbacked slot tagging aligned after withdrawal filtering.**

### Fixed
- Temporal history dimension detection now matches verb phrasings such as running operations for an organization, plural leadership questions, and supplier verb forms without triggering on present-tense or non-temporal queries.
- Temporal history topic matching now reads the entity-stripped query and trims adjacent entity kind words so queries about project-prefixed or company-prefixed entities no longer promote unrelated facts into tier one while preserving real topic queries.
- Slot end derivation now recognizes natural role transitions such as taking on a role or starting a new job alongside explicit correction cues such as scratch and in fact while leaving static statements open across pages.
- Conversation window extraction now remaps unbacked entity indices after purge and withdrawal filtering so surviving unbacked facts keep their slot tags and fuzzy-matched rows never inherit shifted unbacked labels.
