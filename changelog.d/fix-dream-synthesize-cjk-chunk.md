**Dream synthesis splits a Chinese, Japanese or Korean transcript into chunks that fit the model's window.**

### Fixed
- Transcripts are split at the model's window x 0.9 x 3.5 characters, a characters-per-token ratio for English. CJK text spends about one token per character, so a CJK chunk carried about 3.5 times the tokens of its budget: a 400,000-character Japanese transcript stayed one chunk of about 355,000 tokens for a 200,000-token model. The character budget now scales down by the transcript's characters per token, counted the way `estimateTokens` counts them; English transcripts split exactly as before.
