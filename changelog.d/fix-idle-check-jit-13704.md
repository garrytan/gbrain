**Importing into a large Postgres brain stays fast past about 17,000 pages.**

### Fixed
- The write worker checks for new work many times a minute. Once tens of thousands of follow-up jobs waited, Postgres compiled that check for 5 to 6 seconds each time and then ran it in 8 ms, so the check never finished inside its 5-second limit and imports slowed down. It now runs without that compile step, and so does the search for the next follow-up job (#13704).
