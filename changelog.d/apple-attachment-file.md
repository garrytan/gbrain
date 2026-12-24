**GBrain Helper can hand over the file of an iMessage attachment, not only its text.**

### Added
- `GET /v1/imessage/attachment-file` returns one attachment exactly as it was sent: a photo (HEIC included), a video, a voice message, a PDF or anything else. You ask for it by id, and large files come in pieces. A file that is only in iCloud answers `attachment_not_downloaded`.
- It uses the permission you already gave with `attachments-setup`, so a token that may read an attachment's text can now get the file too, also from the one other machine you named. `attachments-setup --off` stops both. An app that includes `HelperCore` gets the route as well.
- Run `apple/helper/scripts/install.sh` on the Mac again to get it. See [Requests](apple/helper/README.md#requests).

<!-- behavior-change: imessage_attachment_file_gst7166 -->
