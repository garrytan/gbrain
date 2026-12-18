**`gbrain files upload` and `upload-raw` record an attachment in the source they target, and never replace another source's attachment.**

### Fixed
- **Attachments and sources in `files upload`** — `gbrain files upload --page` and the object-storage lane of `gbrain files upload-raw` ignored the targeted source (`--source`, `GBRAIN_SOURCE`, `.gbrain-source`): the row went to the `default` source without its page, purging the page left it behind, and an upload could overwrite the attachment of a page in another source. Both now resolve the source as the git lane of `upload-raw` does, link the row to the page in that source, and refuse, before uploading, a path that holds another source's attachment, as the `file_upload` operation does.
