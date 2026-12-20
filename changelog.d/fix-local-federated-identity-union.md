**Fix cross-source identity union on local unqualified federated link reads.**

### Fixed
- Local unqualified federated `get_links` and `get_backlinks` reads now run `unionLinksAcrossIdentity` once across the full resolved federated source scope instead of per-source scalar reads, restoring cross-source co-member edge union when `entity_identity.union` is enabled while keeping non-federated and archived sources excluded.
- Fail closed in `readLinkEdges`, `listEntityIdentities`, and `unionLinksAcrossIdentity` when an empty source allowlist (`allowedSources: []`) is passed without a scalar source id.
- Include `origin_source_id`, `origin_slug`, and `origin_field` in the `unionLinksAcrossIdentity` deduplication key so distinct link origins are preserved.
