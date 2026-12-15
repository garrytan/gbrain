**Build the trimmed `keyword-keyless` image in `harness-check` to speed up pull-request checks.**

### Changed
- Bump `HARNESS_EVALS_PIN` in `.github/workflows/harness-check.yml` to `331dbc3f037e74d1963b74496ce54cd119493dd7` and build the `keyword-keyless` Docker target (four keyless PGLite brains and the install bundle, omitting five unused brain build stages including `--access rules` and `--labels readers` that remain covered by full `--target keyword` runs and gbrain's own test suites).
- Harden the `harness-check` gate step to fail closed on `--target keyword-keyless` missing-brain guard errors and absent scoped trial evidence in addition to non-zero cross-scope rows.
