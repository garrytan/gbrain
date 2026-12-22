**A section titled "C#" or "F#" is found, read and edited under its own name.**

### Fixed

- Saving a new "C" section no longer replaces the text under `## C#`. A heading that ends in `#` with no space before it lost that `#`, so `gbrain get --section "C#"` found nothing, saving "C" with `create_if_missing` overwrote the C# notes, and appending to "C#" twice made two sections. Closing hashes now count only after a space or tab, as in CommonMark, so `## C ##` is still "C". If a section was replaced this way, `gbrain history <slug>` and `gbrain revert` bring the old text back. The outline of a page over 1 MiB saved before this release can still list the heading as "C" until that part of the page is saved again. Reads and edits by section already use the right name there. (#13234)

Contributed by @ArashNasrEsfahani
