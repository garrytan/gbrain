**The upgrade to the newer schema pack keeps iMessage pages, images and saved answers as what they are.**

### Fixed

- Moving a brain from `gbrain-base` to `gbrain-base-v2` turned `imessage`, `image` and `synthesis` pages into plain notes, so features that pick pages by type no longer found them. For example, `gbrain extract-conversation-facts` skipped every iMessage page. The pack now keeps the three types. iMessage pages can give atoms there, like Slack and email pages. (#13757)
- The older collector types `slack-dm-day`, `slack-thread`, `email-digest` and `imessage-daily` now become `slack`, `email` and `imessage` instead of notes. (#13757)

Pages an earlier upgrade already turned into notes stay notes. This update doesn't change them, and neither does another sync. Their old type is kept in the page's `legacy_type`.

Contributed by @DaCal90.
