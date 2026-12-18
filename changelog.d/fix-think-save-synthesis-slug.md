**`think --save` gives each question its own synthesis page, also for questions in Chinese, Japanese or Korean and for long questions that share their first 60 characters.**

### Fixed
- The synthesis slug kept only the ASCII letters and digits of the question, cut at 60 characters: two different questions in Japanese both became `synthesis/untitled-<date>`, and two long questions with the same opening shared one page, so the second save replaced the first. When the ASCII slug drops letters or digits or is cut, it now ends with eight hex digits of a hash of the question's words; a question the ASCII slug spells out in full keeps its slug.
