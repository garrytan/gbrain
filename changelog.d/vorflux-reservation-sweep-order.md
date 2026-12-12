**The freed-space sweep now visits every request in number order instead of skipping some.**

### Fixed
- On a brain with more than 9 requests, the one-time freed-space sweep sorted request numbers as text. Its cursor jumped from 1 to 10, so it never freed the space held by requests 2 through 9. The sweep now walks them in number order, so `freed_bytes` totals can be larger.
