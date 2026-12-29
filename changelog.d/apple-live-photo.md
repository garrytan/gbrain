**GBrain Helper can hand over the moving part of a Live Photo.**

### Added
- In `GET /v1/imessage/attachments`, a Live Photo now has `live_photo_bytes`. `GET /v1/imessage/attachment-file` with `part=live_photo` returns its clip, in pieces like any file and under the same rules. Messages keeps the clip beside the picture without listing it, so until now only the picture could be fetched. A file counts as the clip only when picture and clip together are exactly as large as Messages recorded.
- Run `apple/helper/scripts/install.sh` on the Mac again to get it. See [Requests](apple/helper/README.md#requests).

<!-- behavior-change: imessage_live_photo_ghom398 -->
