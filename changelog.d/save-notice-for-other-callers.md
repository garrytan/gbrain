**A save that leaves out purged facts tells only the owner that the page itself was purged.**

### Changed
- When someone else saves a page over a remote connection, the receipt still gives the numbers of the fact rows it left out. It no longer names `gbrain pages unpurge`, and it reads the same whether the page or only the fact was purged. The local command line and the owner's own credential get the full notice as before. An agent whose credential isn't bound to the owner gets the short one; the owner can then look with `gbrain pages purges list` on the brain host.
