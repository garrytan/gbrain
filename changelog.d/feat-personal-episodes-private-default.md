**Enable private-by-default local execution history on eligible personal host brains with automatic owner-private voice reference and archived conversation linkage.**

<!-- behavior-change: personal_episodes_private_default -->

### Added
- Single-source fail-closed personal-brain eligibility gate and forward-only auto-enrollment for local execution history on eligible personal host brains (`episodes.personal_default.*`) with zero new schema migrations.
- Automatic owner-local resolution of already-authorized private voice references (`voice:v1:<sha256>`) against archived conversation `raw_data` (`voice-ref:v1`) with zero raw audio replication and zero remote exposure.
- Disposable isolated-fixture PGLite and PostgreSQL E2E coverage for fresh and upgraded personal installs, negative controls (shared, unknown audience, mounted, opt-out), forward-only fencing, bounded retention, and explicit stop.

### Security
- Remote MCP publication (`mcp.publish_episodes`) remains off by default, auto-enrolled partitions carry `readers: []`, and non-personal, multi-member, unknown-audience, mounted, thin-client, and remote contexts fail closed with zero auto-capture.
