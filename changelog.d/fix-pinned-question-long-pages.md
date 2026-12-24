**A pinned question now reads the correction you add at the end of a long page, instead of publishing its old answer again as `fresh`.**

<!-- behavior-change: pinned_question_long_pages_13516 -->

### Fixed
- `gbrain questions refresh` gave the model only the first 1,500 characters of each page. When the note that contradicted the answer stood further down, the paid refresh published the old answer and marked it `fresh`. A refresh now always reads what contradicts the current answer, and of a long page the parts that bear on the question. The amount of text per page stays the same. (#13516)
- A contradicting note or fact is also read when many newer notes or facts name the same entity.
- **Not repaired for you:** an answer already published this way stays wrong and `fresh` until its page changes again or you run `gbrain questions refresh <id> --full`, which is one paid model call.
