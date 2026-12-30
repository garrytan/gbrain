**Other saves no longer wait while GBrain stores or opens the facts of a large page.**

### Fixed
- Every save in a brain changes one shared counter. On Postgres, storing a conversation's facts or running `gbrain repair open-facts` held that counter while the facts were written, so all other saves in the brain waited, for up to a second or longer, and some came back as `write_pending`. The counter is now taken last, once the page, its facts and its file are written. Measured on a made-up brain with 300,000 facts and four agents saving: the longest wait for the counter fell from 1.0 s to 0.16 s while conversation facts were stored, and 95 in 100 waits during `repair open-facts` ended within 0.02 s instead of 1.5 s (#11880). Reported by @onchito-walks; the cause was narrowed down with measurements by @joelsartain.
- Cancelling a write that is being published no longer holds up other saves. The cancel waits up to 30 seconds for the outcome and then returns the write as it stands.
- An older GBrain can keep saving into the same brain beside this version.

### For contributors
- `js-yaml` is at 4.3.3, which limits how much work a crafted YAML file can cause (GHSA-2xrw-5p2q-h55j).
