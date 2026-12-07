**`gbrain repair slug-spelling` previews on a Rust brain, including legacy stored spellings.**

### Fixed
- On a Rust brain the slug-spelling repair stopped with an unsupported-engine refusal before it read anything. Its preview reads are now typed engine calls the Rust engine serves, so the preview runs and lists legacy stored spellings when a seeded or older store contains one. Applying a listed move now refuses with the typed raw-SQL capability error before writing: the move still requires raw attachment and guard reads that the Rust engine does not serve.
