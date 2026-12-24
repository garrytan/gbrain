**If you let your model read chat pages in formats GBrain doesn't know, pages with long messages are now read instead of paid for on every run.**

### Changed

- The dream cycle no longer skips transcripts that contain the word "medical" or "therapy". Words you saved in `dream.synthesize.exclude_patterns` still leave transcripts out.

### Fixed

- With `conversation_parser.llm_fallback_enabled` on, reading a chat page in an unknown format now works when its messages are several sentences long. The model's answer was cut off, so such a page was never read and was paid for again on every run. An answer that is cut off anyway is asked for again in smaller parts. When one message alone is too long for the model, the run says so and doesn't pay again. Messages with only a time now always get the page's date; the model sometimes dated them 1970.
- Three skills no longer say that `secrets.on_write redact` hides passwords in everything saved: it covers remote page writes only. The conversation import skill now says where to see what the importer replaces by itself.

Contributed by @DaCal90

<!-- behavior-change: dream_no_default_exclusions -->
