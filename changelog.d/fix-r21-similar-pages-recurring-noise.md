---
bump: patch
---

**Suppress weak title-only similar-page advisories for recurring chronological and template page types.**

### Fixed
- Skipped tier-4 `similar_title` matching in `put_page.similar_pages` for recurring chronological and template page types (`report`, `relay-conversation`, `conversation`, `source`, `meeting`, `daily`, `weekly`, chat and mail streams, `gbrain report` notes carrying `report_type`, and `unify-types` retyped recurring notes carrying `legacy_type`), eliminating repetitive advisory noise on dated entries while keeping `TITLE_SIMILARITY_FLOOR` at `0.55`.
- Preserved stronger structural matches (`exact_title`, `alias`, and `same_name_other_directory`) on all page types and kept all four tiers active for durable entity and knowledge duplicates (`person`, `company`, `project`, `topic`, `concept`, and ordinary notes).
- Hardened `findSimilarPages` and `similarPagesAdvisory` to fail closed when `excludePrivate` or `remote` is omitted and to keep `readable_by` member-access checks enforced for remote callers even when `search.remote_private_pages` is relaxed.
