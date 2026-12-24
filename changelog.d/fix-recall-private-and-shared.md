**`recall` finds a person who has a page in your private and in the shared source.**

### Fixed
- When a person had a page under the same name in a private source (`gbrain sources set-private`) and in one other source, `recall` returned no facts and called the name ambiguous. It now returns the facts from both that the caller may read, each with its source.
