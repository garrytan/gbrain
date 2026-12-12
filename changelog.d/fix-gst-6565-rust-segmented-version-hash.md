**Return stored content fingerprints on Rust segmented-page versions to match PGLite and Postgres.**

### Fixed
- Kept the stored `content_hash` field on segmented-page snapshots returned by `createVersion` and `getVersions` in the optional Rust engine adapter (for both body-included and metadata-only reads, as well as `updateSlug` and `setSegmentedVersionHash` readbacks) while preserving null/omitted `content_hash` behavior on inline versions.
- Updated segmented-body engine parity and Rust store codec tests to verify exact `content_hash` parity across published segmented pages, unpublished shells, `setSegmentedVersionHash`, `updateSlug`, and inline controls, and refreshed the Rust shadow adapter digest table.
