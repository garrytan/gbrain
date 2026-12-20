**Enforce immediate write-scope refusal on OAuth start, report `side_effects: none` on secret CAS conflicts, and isolate connections tests from ambient provider env vars.**

### Fixed
- Validate and refuse write-capable OAuth scopes (`403 WRITE_SCOPE_REFUSED`) before checking OAuth client configuration in `/admin/api/v1/connections/:id/oauth/start`.
- Set `side_effects` to `"none"` on `409 GENERATION_CONFLICT` responses from `/admin/api/v1/connections/:id/secret` while keeping the error detail explicit that nothing changed and any prior secret stayed untouched.
- Clear and restore ambient provider environment variables in `test/serve-http-connections-v1.test.ts` via `envForFile` so the end-to-end `buildServeHttpApp` test passes even when keys such as `EXA_API_KEY` are set in the runner environment.
