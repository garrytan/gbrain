**Six small fixes from outside contributors: thin-page enrichment keeps stubs with a long history, doctor keeps a finished trust scan, atom drains reach old pages and archive sources, the dream verifier accepts dates a transcript says in words, and link replays survive a dropped connection.**

### Fixed
- Thin-page enrichment measures a stub by its body alone, so a stub whose attribution timeline keeps growing stays eligible in every order and on every engine (#9895, thanks @javieraldape).
- `gbrain doctor` no longer forgets a completed `gbrain trust scan` after seven days: routine checkpoint cleanup keeps the scan's cursor on every engine, so doctor stops reporting old rows as unreviewed (#10650, thanks @dheerajc8073).
- Atom extraction no longer starves the oldest pages of a large backlog: each discovery batch now takes half its pages from the newest and half from the oldest (#10486, thanks @Masashi-Ono0611).
- Autopilot now submits the atom auto-drain for a source with no local folder, such as the conversation archive, under the same daily cap as other sources (#10484, thanks @Masashi-Ono0611).
- The dream verifier no longer quarantines a date that the transcript states as "Friday", "last Monday", "yesterday", "today" or "tomorrow": those phrases resolve against the date in the transcript's file name (#10531, thanks @Masashi-Ono0611).
- A brief connection loss while `gbrain extract` replays link writes one by one is retried with the existing bulk backoff instead of ending the whole walk (#10477, thanks @Masashi-Ono0611).
