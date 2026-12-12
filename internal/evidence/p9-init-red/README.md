# Red logs for the Rust init findings (part 9 audit, for the part 8 owner)

Each log is one run of the matching `test/rust-init-audit-*.test.ts` file on bfb1bcb72e (same init.ts/init-rust.ts bytes
as part 8 head 2ec10be9e7), Rust arm, keyless throwaway HOME. Each file has one passing PGLite control and one failing Rust case.

| Log | Failing Rust case | PGLite control |
|---|---|---|
| INIT-ROUTING-red.log | keyless `init --rust` advertises `gbrain init --force --pglite --embedding-model <id>`, which re-points config at a new brain.pglite | pass: keyless PGLite advice keeps PGLite |
| INIT-OPTIONS-red.log | `init --rust --search-mode tokenmax --surface verbs` leaves search.mode unset, no picker line, no surface notice | pass: stores tokenmax, shows `--surface verbs` |
| INIT-CONFIG-red.log | forced `init --rust` drops mcp.publish_skills:false, self_upgrade, protocol_installed_at | pass: forced PGLite keeps all three |
| INIT-ERRORS-red.log | bad embedding preflight returns internal_error | pass: `{status:'error', reason:'preflight_failed', code:'config_error'}` |
