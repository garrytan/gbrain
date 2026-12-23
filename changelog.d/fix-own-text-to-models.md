**Your iMessages, diary entries, private facts and private pages now reach the models you set up like everything else in your brain.**

### Changed

- iMessage days and diary pages now go to atom extraction, and diary pages also to fact and timeline-event extraction. They were left out because they are personal. Atoms, facts and events keep the page's visibility, so people who can't read the page can't read them either. Existing pages are caught up under the atom extraction caps you already have.
- The dream cycle no longer skips transcripts that contain the word "medical" or "therapy". Words you saved in `dream.synthesize.exclude_patterns` still leave transcripts out.
- Chat pages in a format GBrain doesn't recognize now go to your utility model to be read during conversation fact extraction, instead of being skipped until you turned that on. Pages that read as prose still settle for free. `gbrain config set conversation_parser.llm_fallback_enabled false` turns it off.
- `gbrain facts relink` sends private facts to the fact-extraction model like all others. `--include-private` still works and no longer changes anything; the $1 default cap and `--no-llm` stay.
- The people model check (`cycle.synthesize_people.enabled`, off by default) follows the model and sources you configure. Changing the model or adding a source used to stop it until you turned it on again.
- With the Anthropic batch route on, private pages, owner-only sources and chat transcripts batch at half price like every other page. Turning the route on prints once how long Anthropic keeps a batch. `gbrain batch allow` is no longer needed, and `gbrain batch revoke` fails because it no longer holds anything back.

### Fixed

- Reading a chat page in an unknown format now works when its messages are several sentences long. The model's answer was cut off, so such a page was never read and was paid for again on every run. An answer that is cut off anyway is asked for again in smaller parts. When one message alone is too long for the model, the run says so and doesn't pay again. Messages with only a time now always get the page's date; the model sometimes dated them 1970.

Contributed by @DaCal90

<!-- behavior-change: own_text_to_models -->
