**`dream` no longer pays again for a page whose take extraction came back cut off or unreadable.**

### Fixed
- `propose_takes` holds such a page after the first reply it can't use, instead of paying for it in three runs. This also counts when the page fails alone, when every page of a run fails, and when the run is stopped later; before, those pages were paid for on every run. A held page is sent again when its text or the model changes. After raising `dream.propose_takes.max_tokens`, release held pages with `gbrain takes propose --retry-failed`. Part of #13157, reported by @DaCal90.
- If the model itself is broken for a while, pages with nothing wrong are held too: up to 5 a run when it can't read any page, and every page it fails on (a run covers up to 100 pages) when it still reads some. No page text is lost, `gbrain takes propose --failed` lists them and `--retry-failed` releases them. A change of model releases them too.

<!-- behavior-change: propose_takes_unusable_reply_held_13157 -->
