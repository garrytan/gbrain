**On a big brain, catching up links and matching companies after a sync no longer keeps the database busy for hours.**

### Fixed
- After an update that reads links again, GBrain works through its pages in batches of 25. Each batch also checked every wanted link in the whole brain. A batch now checks only the wanted links of its own pages. On a made-up brain with 800,000 pages and 100,000 wanted links, a batch went from 457,493 blocks (8 kB each) and 246 ms to 409 blocks and 4 ms.
- Matching companies across sources compared every company page with every linked identity in the brain. It now reads the identities once per answer: from 8.1 seconds to 0.15 seconds for 5,000 companies on the same brain.
- Links between sources looked up their target pages by reading all pages of the brain. They now use the index: from 501,521 blocks to 7,220 for 200 pages.

The pages found and the links written are the same.
