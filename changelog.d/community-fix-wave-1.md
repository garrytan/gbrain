**Two small fixes from outside contributors: thin-page enrichment keeps stubs with a long history, and doctor keeps a finished trust scan.**

### Fixed
- Thin-page enrichment measures a stub by its body alone, so a stub whose attribution timeline keeps growing stays eligible in every order each engine supports (#9895, thanks @javieraldape).
- `gbrain doctor` no longer forgets a completed `gbrain trust scan` after seven days: routine checkpoint cleanup keeps the scan's cursor on every engine, so doctor stops reporting old rows as unreviewed (#10650, thanks @dheerajc8073).
