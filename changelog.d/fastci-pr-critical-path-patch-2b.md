**Build the trimmed `keyword-keyless` image in `harness-check` to speed up pull-request checks.**

### Changed
- Bump `HARNESS_EVALS_PIN` in `.github/workflows/harness-check.yml` to `331dbc3f037e74d1963b74496ce54cd119493dd7` and build the `keyword-keyless` Docker target (four keyless PGLite brains and the install bundle, skipping five unused brains with fail-closed missing-brain guards) while keeping 100% keyless assertion and cross-scope gate parity.
