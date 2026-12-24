---
kind: fix
---
The dream cycle's propose_takes step no longer pays again for a page whose reply was cut off or could not be read. The page is held after the first such reply and sent again when its text or the model changes. gbrain takes propose --failed lists held pages, and gbrain takes propose --retry-failed releases them, for example after you raised dream.propose_takes.max_tokens.
