**The GBrain plugin in Codex updates itself again, also when it has been stuck on an old version.**

<!-- behavior-change: codex_plugin_source_moved -->

### Fixed
- Codex downloads a plugin's whole repository and stops after 30 seconds, and GBrain's takes minutes with all its branches, so a plugin added with `garrytan/gbrain@codex-plugin` stayed on the version it was installed with. Each release now also publishes the plugin as a small git repository, which Codex downloads in about a second.
- `gbrain upgrade` changes the source of such a plugin in Codex's `config.toml` to the small repository, and Codex gets the new plugin at its next start. It changes only the entry the documented command wrote; a marketplace with another source, another ref, or none stays as it is.
- New installs use `codex plugin marketplace add https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git` ([Codex guide](docs/mcp/CODEX.md#install-as-a-codex-plugin-recommended)). Claude Code is unchanged: it never had the problem.
