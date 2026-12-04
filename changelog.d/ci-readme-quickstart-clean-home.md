**Add a CI job that runs the README quick start in a clean keyless HOME and asserts a cited search hit and a typed graph edge.**

### Added
- Add `.github/workflows/readme-quickstart.yml` on `ubuntu-latest` to run the self-hosted quick-start commands from `README.md` on pull requests and master pushes without any API keys.
- Add `scripts/ci-readme-quickstart.ts` to parse the primary self-hosted commands and example Markdown note directly from `README.md`, execute them in an isolated temporary `HOME`, and fail if any step exits non-zero, if search returns no cited hit from imported notes, or if backlinks return no typed graph edge.
- Add `test/scripts/ci-readme-quickstart.test.ts` covering README extraction, keyless environment isolation, and fail-closed assertion behavior.
