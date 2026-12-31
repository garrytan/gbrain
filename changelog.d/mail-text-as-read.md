**A mail's page no longer holds text its reader never sees.**

### Fixed
- Text a sender hides in an HTML mail with `display:none`, `font-size:0`, `opacity:0`, a box of height 0 that cuts its content off, or the color of its own background stays out of the page, whether the style is on the element or comes from a simple rule in the mail's style block. The same goes for Calendar descriptions and published-work feeds. (#15085)
- In doubt text stays: what only phones or dark mode hide is kept, and so is white text unless the same element has a white background too (a picture can lie between the text and the white of the mail around it). A newsletter's hidden preview line goes, because its reader doesn't see it either. Pages already saved change only when their thread is read again.

Reported by @Shyrka973. Contributed by @DaCal90: mail layouts whose visible text an earlier draft of this fix left out.

<!-- behavior-change: mail_text_as_read_15085 -->
