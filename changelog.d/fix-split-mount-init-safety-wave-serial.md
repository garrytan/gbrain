**Split the mount and init safety-wave serial test suite into three balanced files so CI serial runs stay well below the 300-second per-file timeout.**

### Fixed
- Split `test/mount-init-safety-wave.serial.test.ts` into three balanced serial test files (`test/mount-init-safety-wave.serial.test.ts`, `test/mount-init-safety-wave-part2.serial.test.ts`, and `test/mount-init-safety-wave-part3.serial.test.ts`) sharing a common harness in `test/helpers/mount-init-safety-wave.ts`, preserving all 49 test cases and 565 assertions unchanged.
- Updated `scripts/serial-files.tsv`, `test/postgres-unit-arms.txt`, `scripts/structural-suites.tsv`, and `.gitleaks.toml` so serial discovery, the live Postgres dual-engine arm, the structural test inventory, and the exact-value synthetic test-secret allowlist track all three split files accurately.
