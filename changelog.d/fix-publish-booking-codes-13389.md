---
important: security
---
**`gbrain publish` masks the booking code itself, not the word before it.**

<!-- behavior-change: publish_masks_booking_codes_13389 -->

### Fixed
- `Confirmation number: ABC123` was published as `Confirmation: on file: on file: ABC123`, with the code readable in the HTML page, the unlocked password-protected page and `--markdown`. It is now `Confirmation number: on file`. This also covers codes split by hyphens or spaces, in backticks, links and tables, on the next line, and several codes in one line. Contributed by @DaCal90 (#13389).
- A line that looks like a booking confirmation but whose code cannot be masked for certain stops the command, writes nothing and names the line. So does a booking link that may hold the code, and a masked code that appears again elsewhere on the page. `--publish-anyway` shares it as it is.
- "conference", "confidence", "configuration" and `Confirmation: pending` are published as written.
- The publish and brain-pdf skills now say what publish does not recognize, such as codes labelled "PNR" or "booking reference".

**If you shared a trip or booking page before this version, check the copy.** Publish keeps no list of copies. In the folder that holds them, `grep -l "on file" *.html *.md` names the unprotected ones to look at; open a password-protected one with its password. Publishing the page again with the same `--out` replaces that file. A copy you already sent or uploaded has to be replaced where it is.
