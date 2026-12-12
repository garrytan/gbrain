**Clearer operator diagnostics for inactive OAuth sources, recreated managed checkouts, and settled page-size warnings.**

### Fixed
- Surface inactive write and read sources on local OAuth client inspection and rejected rescopes while keeping anonymous registration and first-consent errors free of stored source IDs, and align the OAuth client scope health check in doctor with archived and missing write or read grants (contributed by @exGeni).
- Report an explicit `unbound_recreated_root` refusal when adding a re-cloned managed checkout or Git subdirectory over a removed source, naming both supported recovery paths in the refusal and in the write-refusal and topology guides without loosening ownership checks (contributed by @exGeni).
- Settle historical pure `PAGE_OVERSIZE_WARN` audit events in doctor once the live page shrinks to or below the active warn threshold or is deleted on a registered source, reading bounded SQL size metadata under the doctor statement deadline while preserving bypass, hard, soft, flag, mixed-reason, and unregistered-source warnings (contributed by @Kkkkkuro).
