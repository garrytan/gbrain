**`gbrain google disconnect` now says which sources still hold the account's synced mail, calendar and contacts, and how to delete them.**

### Changed
- Disconnecting a Google account removed its tokens but said nothing about the pages, embeddings and facts its sources had already imported, so they stayed in the brain unnoticed. Disconnect now names each linked source and the `gbrain sources remove <id> --confirm-destructive` command for it, and `--json` adds `linked_sources`, `synced_data_retained` and `next_action.commands`. Nothing is deleted automatically.
