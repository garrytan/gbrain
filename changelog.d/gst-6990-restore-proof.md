---
important: data-loss
---
**`gbrain backup create` now saves your source folders and local attachments too, so a restore brings back the whole brain.**

### Fixed
- A backup held the database but not the files of a source that lives in its own folder, not even GBrain's own content folder. Notes Git had not committed and pictures next to them were missing after a restore. They are now in the archive as they are on disk, on new and upgraded brains, with nothing to switch on.
- Local attachments come back and open at once after a restore.
- The files of each source are in `restored-sources/<source id>` under the new root, and the restore prints the path. The source stays unconnected until you connect it: [the steps](docs/guides/in-agent-setup.md#connect-the-restored-files). Connecting it keeps pages and facts that are only in the database.
- A file that doesn't fit or can't be read is left out and named, and the backup still finishes. Git history, `node_modules`, caches, browser profiles and links are not in the archive.

**Backups get larger.** They grow by the size of your source folders and local attachments, up to the archive's 8 GiB, and need that space twice while they are written. `gbrain backup create` prints the size, each folder's share and the free disk space before it copies them. To leave a folder out, use `--skip-source <id>`; to leave out all of them and the attachments, `--no-source-files`.

**Keep backups in a safe place.** They hold your source folders as they are, so also files such as `.env` with passwords or keys in them. A restore doesn't write `.env` files and a few other files that programs take settings from; it names each one. They stay in the backup, and `gbrain backup extract <backup file> --file "<path>" --output <new path>` gets them out.
<!-- behavior-change: backup_includes_source_files_gst6990 -->
<!-- behavior-change: backup_size_skip_extract_gst6990 -->
