**Your portable profile now moves in and out of ChatGPT and Grok, with presets that say what to copy and where to paste it.**

### Added
- `gbrain profile import --from chatgpt` reads ChatGPT's saved memories, and `--from grok` (or `--from chatgpt --format custom-instructions`) reads the custom instructions ChatGPT and Grok keep: the about-you box becomes profile facts, the how-to-respond box becomes facts with the new `instruction` facet.
- Piped input: `pbpaste | gbrain profile import --from chatgpt` previews what you copied; the preview keeps a private copy, so the printed apply and `--resume` work after the pipe is gone. With nothing piped, `--from <product>` prints the copy steps and the prompt to paste.
- `gbrain profile export --for chatgpt` and `--for grok` write the custom-instructions boxes, filled by facet priority up to each product's character limit, and name what did not fit. `--preview` lists exactly what would leave, `--include <fact id>` adds one private fact and `--facets` narrows the export.
- New refusals `profile_flag_conflict` and `profile_format_unknown`.

### Documentation
- The profile guide has a presets table, the box limits with their sources and the date each was checked, and plain steps for pasting into ChatGPT and Grok; the Grok Bot guide links them.

<!-- behavior-change: portable_profile_chatgpt_grok_p2 -->
