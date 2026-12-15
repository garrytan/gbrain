**Compile POSIX `bun install -g` installs to ESM bytecode in the background so commands start faster without parsing TypeScript on every run.**

### Performance
- Global `bun install -g` installs on Linux and macOS now trigger a detached background build on first run that compiles `src/cli.ts` and the skill-resolver hook worker with `--bytecode` ESM and `autoloadBunfig: false`, verifies the binary, and atomically points the global `bin/gbrain` symlink at the compiled binary inside the package directory.
- Set `GBRAIN_NO_BYTECODE=1` to run `src/cli.ts` directly via `bun` instead of the compiled binary. Any build, disk-space, codesign, or smoke failure leaves the `src/cli.ts` symlink untouched and records the failure for that package fingerprint so it does not retry in a loop.
- `bun link`, `bun src/cli.ts`, and Windows remain source-mode, and `bun remove -g gbrain` cleans up the compiled binary along with the package directory.
- Updated `upgrade`, `bun-floor`, `runtime-build`, `skillpack`, `telemetry`, `skills-block`, `hook-launcher`, and service installers so bun-global compiled binaries preserve canonical install classification, stable global symlink paths, and host `bun` runtime discovery.
