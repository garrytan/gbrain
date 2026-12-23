**The conversation archive keeps everything said in OpenClaw: long messages whole, and the part of a day before `/new` or `/reset`.**

### Fixed
- Long OpenClaw messages are archived whole. They were cut at 8,000 characters, and messages over 128 KiB were left out, while the run reported success (#13413). Contributed by @DaCal90.
- After `/new` or `/reset`, the archive keeps both what was said before it and the rest of that day, instead of leaving the day as it was (#13415). Contributed by @DaCal90.
- Sessions archived in OpenClaw are read too.
- When OpenClaw has text it does not return, `gbrain transcripts archive run` and `backfill` exit 1 and name the day (`archive_message_cut`, `archive_messages_unread`).
- An OpenClaw day whose page you deleted is not written again, and an edited page is left as you wrote it. Later messages follow in a further part.
- A run that stopped halfway through an OpenClaw day is finished by the next run, without writing over what you changed in between.

### Changed
- After the upgrade, upkeep reads older OpenClaw days once more and adds the missing text to their pages, each message once; if OpenClaw could not answer in full, upkeep tries again once a day, and after a week once a week. The new text is not embedded until you approve it with `gbrain embed --held`. To do it now, run `gbrain transcripts archive backfill --from <day>`.

<!-- behavior-change: openclaw_archive_full_text_13413 -->
