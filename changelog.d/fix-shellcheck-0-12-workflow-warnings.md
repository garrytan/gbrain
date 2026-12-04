**CI workflow checks pass again with shellcheck 0.12.0.**

### Fixed
- Pull requests that change a workflow file no longer fail Actionlint on 13 new shellcheck 0.12.0 warnings in the heavy-test, scale-tier and main test workflows. The scripts do the same work; only the shell forms changed (`cp -R`, and `grep` reading a here-string or process substitution instead of a pipe).
