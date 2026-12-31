**A full sync of a very large source no longer holds up searches.**

### Changed
- While `gbrain serve` answers a request, a sync running in it works in short stretches with rests in between. With 350,000 files, a search beside a sync took about 10% longer on average than one alone. Before, it took 43% to 119% longer, and single searches waited up to two seconds. The sync itself takes longer while searches run, and works at full speed again as soon as none do.
- Reading the links of changed and older pages after a sync gives way to searches too. It no longer loads the text of every page a link points to, only its title and properties. The links it finds are the same. During a small sync and the link reading after it, the slowest search took under half a second instead of 1.5 to 1.8 seconds.

### Fixed
- A sync remembers which files it has already compared with Git. It kept at most 100,000 of them, so in a larger source it read and hashed the rest again in every round. It now keeps up to 600,000. With 150,000 such files and a cold disk, the first read took 11 seconds instead of 62.
- Saving that list and three other steps of a sync no longer hold up everything else in the process, each for up to a second.
- The list of page names that links are looked up in took 0.4 seconds to build when 20,000 pages shared one file name, such as `readme`, and 2.4 seconds with 50,000. It now takes about 0.02 seconds, and on a large source other work gets a turn in between.
- Reading the links of a page over 1 MB no longer keeps the page's whole text in memory while it runs. For a 32 MB page that was about 30 MB.

Contributed by @DaCal90: a sync gives way to tool calls over stdio too, not only over HTTP.
