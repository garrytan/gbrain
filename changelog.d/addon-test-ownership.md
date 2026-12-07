**Native-addon checks now run when their test inputs change.**

### Fixed
- Run native-addon checks when their source, helper, fixture or test configuration inputs change. Require all 25 backup round-trip cases in the required addon lane.
- Run native-addon checks when the prebuilt writer-lock binaries change, and count every engine-parity test that the addon lanes run.
- Stop crediting test runs to jobs that neither supply nor require the native addon.
