**The upgrade-matrix GitHub fixture now serves pinned external GitHub release tarballs declared in active commits, unblocking upgrades to releases that depend on packages like `@gskills/core`.**

### Fixed
- The upgrade-matrix TLS proxy discovers non-`garrytan/gbrain` pinned GitHub release tarball URLs from active refs' `package.json` and `bun.lock`, fetches each asset once server-side across GitHub release-asset hosts, verifies SHA-512 integrity against `bun.lock` when present, and serves cached `200` responses over the local proxy.
- Unlisted `github.com` URLs, floating release paths, and `garrytan/gbrain` paths on `github.com` still return `404`, while every `garrytan/gbrain` tarball and raw-file request continues to resolve exclusively from the local mirror and external tarball fetches are logged distinctly with `external_dep`.
