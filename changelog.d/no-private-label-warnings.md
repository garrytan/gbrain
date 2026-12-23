**GBrain stops warning and asking about things that are fine.**

### Changed
- Saving, importing or syncing a page with a label such as `access: personal` no longer adds a `privacy_label_ignored` notice, and `gbrain doctor` no longer has the check of that name. The label never changed who could read the page, and it still doesn't.
- Who can read a page is unchanged: `visibility: private`, `readable_by`, folder rules and the recognized values of `access` and `confidentiality` work as before. The [access guide](docs/guides/access-designations.md#unrecognized-label-values) lists those values.
- `gbrain doctor` and `gbrain advisor` no longer ask you to confirm that automatic event extraction is on. The upgrade tells you once what it costs, and the `auto_chronicle` check names the command that stops it.
- `gbrain advisor` no longer repeats the offer to save facts automatically. It stays off until you turn it on; `gbrain init` and upgrades still offer it.
- `gbrain doctor` no longer suggests removing a `chat_fallback_chain` that works. A chain it can't read or with a bad entry still warns with the fix.
- `gbrain doctor` no longer asks you to claim sources from before trust tiers. It names them and says how to label them as yours.
- `gbrain transcripts audit-unwritten` counts a promised save that never happened, also when the conversation contained a key.

<!-- behavior-change: privacy_label_warning_removed -->
