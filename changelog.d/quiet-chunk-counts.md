**`gbrain sources status` counts the chunks of a big brain without reading them all.**

### Fixed
- `gbrain sources status`, `gbrain sources audit` and the routing check of `gbrain doctor` count each source's chunks and the ones with a vector. They looked at every chunk for that, which reads the largest table of a brain. Both counts now come from indexes. On a made-up brain with 1,200,000 chunks the whole count reads 90,775 blocks (8 kB each) from disk, 240,905 before; what is left are the pages. The numbers are the same. A brain that searches another vector column than the default one still reads the table.
