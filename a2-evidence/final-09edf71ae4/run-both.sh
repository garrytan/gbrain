#!/usr/bin/env bash
cd /var/tmp/m3/a2 && echo "head=$(git rev-parse HEAD) addon_sha=$(sha256sum rust/target/addon/*.node | cut -c1-16)" > /var/tmp/m3/a2-ev/final/head.txt
/var/tmp/m3/a2-ev/final/suites-local.sh
/var/tmp/m3/a2-ev/final/suites-pg.sh
