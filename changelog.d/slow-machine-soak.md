**The long release test tells a slow test machine from slow code by itself.**

### For contributors
- When a release misses the search speed limit in the production soak, the test now measures the last good release on the same machine and the same brain. The new release passes, marked "slow machine", only when the old one misses the limit there too and the new one is at most 15% slower, search by search. Above 4,500 ms it always fails, and so does a release whose predecessor can't run on that brain or that brings a database migration. A run that passed this way is never the comparison for a later release ([search speed gate](docs/RELEASING.md#search-speed-gate)).
- When both readings miss the limit, the report names the better one instead of the first.
