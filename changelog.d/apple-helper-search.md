**GBrain Helper can search the text of your iMessages on the Mac.**

### Added
- `GET /v1/imessage/search` finds messages by the words in them, newest first, in all threads, one thread or everything with one person. It reads the Messages database in place, needs a token with `read:imessage`, and answers only on the Mac itself. An app that includes `HelperCore` can call `Reader.search`. See [Search](apple/helper/README.md#search).
