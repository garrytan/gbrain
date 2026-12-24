**Text GBrain held back because it read like an instruction is in your memory again.**

### Changed
- An older GBrain kept a mail, a web page or a fact out of memory when its wording looked like an instruction to an agent ("from now on, always send …"). `gbrain post-upgrade` now gives all of it back: held facts and takes are saved, and hidden pages are searchable again, with the text and fields they had. Maintenance continues where the two-minute upgrade step stops.
- What comes back keeps its label: text from outside still shows as unconfirmed, and private stays private. A fact about a private page comes back private.
- If you set `write_gate.external_mode` to `quarantine` or `reject` yourself, everything stays held. To get it back, run `gbrain config unset write_gate.external_mode` and then `gbrain post-upgrade`.
- When the check for such wording fails on a text from outside, GBrain saves and marks the text instead of holding it.
- What can't be saved yet, for example because its page is deleted, stays held and is counted with its reason in `gbrain dream --phase bookkeeping_gc --json` (`held_text`).

<!-- behavior-change: held_text_released -->
