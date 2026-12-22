**A section titled "C#" or "F#" is found and edited under its own name.**

### Fixed
- A heading that ends in `#` with no space before it (`## C#`) lost that `#`, so `get --section "C#"` found nothing, a second append with `create_if_missing` made a duplicate section, and saving a new "C" section replaced the C# notes. Closing hashes now count only after a space or tab, as CommonMark says: `## C ##` is still "C".
