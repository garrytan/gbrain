**A Rust brain now answers the stored-config read behind resumable backfills and the calibration profile read and wave purge.**

### Changed
- `readStoredConfigValue` (the backfill cursor read), `getLatestCalibrationProfile` (`gbrain calibration`, brainstorm) and `purgeCalibrationProfilesByWave` (`gbrain calibration --undo-wave`) are served from the Rust store instead of refusing with `engine_capability_missing`.
- Tests: `test/engine-parity/stored-config-value-direct.test.ts` and `calibration-profiles-direct.test.ts` check each on PGLite, Postgres and Rust.
