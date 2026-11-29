**Three small fixes from outside contributors: thin-page enrichment keeps stubs with a long history, doctor keeps a finished trust scan, and link replays survive a dropped connection.**

### Fixed
- Thin-page enrichment measures a stub by its body alone, so a stub whose attribution timeline keeps growing stays eligible in every order and on every engine (#9895, thanks @javieraldape).
- `gbrain doctor` no longer forgets a completed `gbrain trust scan` after seven days: routine checkpoint cleanup keeps the scan's cursor on every engine, so doctor stops reporting old rows as unreviewed (#10650, thanks @dheerajc8073).
- A brief connection loss while `gbrain extract` replays link writes one by one is retried with the existing bulk backoff instead of ending the whole walk (#10477, thanks @Masashi-Ono0611).
