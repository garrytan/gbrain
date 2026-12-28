**The opt-in Rust engine starts a large brain without filling the machine's memory.**

### Fixed
- When the engine makes its search indexes, for a new brain or one made again from Git, it now writes them down as it goes. Before, it kept the words of every page in memory until the end. With 100,000 made-up pages the peak fell from 1.7 GB to 0.6 GB, in the same time.
