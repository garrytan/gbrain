---
bump: patch
---
**`gemini-3.8-flash` and `gpt-5.5` are counted at the price their providers charge.**

### Fixed
- `gemini-3.8-flash` counted at $0.75 per million input tokens, $3.75 output and $0.075 cached. That is Google's price through December 31, 2026. gbrain now uses the price from January 1, 2027: $1.50, $7.50 and $0.15. Until then, estimates and spending limits count twice what Google charges for this model (#13487).
- `gpt-5.5` counted at $4 per million input tokens and $16 output, with no cached price. OpenAI charges $5, $30 and $0.50 for requests up to 272,000 input tokens, and $10, $45 and $1 above that (#11993).

### To take advantage
Nothing to do after upgrading. A spending limit for one of these models now stops earlier, at the amount you set. A price you set yourself with `gbrain pricing set` still wins.
