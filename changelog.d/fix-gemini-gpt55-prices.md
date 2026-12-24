---
bump: patch
---
**Five wrong or missing model prices now match what Google and OpenAI charge.**

### Fixed
- `gemini-3.8-flash` counted at $0.75 per million input tokens, $3.75 output and $0.075 cached. That is Google's price through December 31, 2026. gbrain now uses the price from January 1, 2027: $1.50, $7.50 and $0.15. Until then, estimates and spending limits count twice what Google charges for this model (#13487).
- `gpt-5.5` counted at $4 per million input tokens and $16 output, with no cached price. OpenAI charges $5, $30 and $0.50 for requests up to 272,000 input tokens, and $10, $45 and $1 above that (#11993).
- `gpt-5.6-terra` counted at $2.50 per million input tokens and $15 output, with no cached price. OpenAI charges $2, $12 and $0.20 for requests up to 272,000 input tokens, and $4, $18 and $0.40 above that (#11996).
- `gemini-3.5-flash-lite` had no cached price, so cached input counted at the full $0.30. It now counts at $0.03 (#12002).
- The Gemini 4 models now have a price for text written to the cache: 1.25 times the input price, which Google charges from January 12, 2027. Google doesn't report how many tokens it wrote, so gbrain still counts them at the normal input price in its own calls. For new text that Google caches, the real cost is then up to a quarter higher than the input cost gbrain shows.

### To take advantage
Nothing to do after upgrading. A spending limit for `gemini-3.8-flash` or `gpt-5.5` now stops earlier than before, and one for `gpt-5.6-terra` usually later. A price you set yourself with `gbrain pricing set` still wins.
