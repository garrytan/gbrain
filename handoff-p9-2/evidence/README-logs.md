# Evidence logs (red / green / revert-red)

INDEX.tsv lists each log with its bun pass/fail counts and its first failing case.
The `.log` files are force-added because the repo `.gitignore` ignores `*.log`.

Caveats:
- MIG-01, MIG-02 and MIG-03 red logs are copies of their revert-red logs (real runs; the fix and test landed in one step).
- MIG-04 revert-red was rerun for real (2 fail / 26 pass).
- MIG-10 revert-red used the pre-own_json addon.
- MF-RECUT getLatestCalibrationProfile and purgeCalibrationProfilesByWave red logs are the same whole-file run (3 cases).
- SURFACE-READCHRONICLE-green has 1 fail: listCatalogRelations / readCatalogSchemaVersion unclassified, inherited from part 8 cb3216f8e9. The readChronicleRow case is the one that flips.
- MIG-11-red.log with MIG-11-test.ts: should-fix, follow-up (failback fingerprint agreement). Not built.
- sf-b, sf-a test-only findings use planted-defect reds (logs named *-red-planted*).
