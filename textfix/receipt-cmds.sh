#!/bin/bash
# TEMPLATE, not yet runnable as is: the /ship review passes (ship-textfix-1) had not finished when this was written.
# Fill every <...> from the finished run in /var/tmp/ra/ship-textfix/ship-textfix-1, then run with the PR number.
# review_exclude digest master expects (from `gstack-ship-receipt write` on origin/master@ffab42f2bb):
#   6f74d98ce4542b48a9d5e059b8a7ac4c772355b7295d61f44b375006ebcbf94b
. /var/tmp/ra/textfix-ship-env.sh
PR="<PR>"
gstack-review-scope summary <flags from the finished review: --pass, --range-base, @findings file> --review-exclude 6f74d98ce4542b48a9d5e059b8a7ac4c772355b7295d61f44b375006ebcbf94b
gstack-ship-receipt write --pr "$PR" --head <final pushed head> --review-exclude 6f74d98ce4542b48a9d5e059b8a7ac4c772355b7295d61f44b375006ebcbf94b <@file args from the run>
# Listed, not run here:
#   gstack-ship-budget close --run ship-20261212T082305-f43778 ...
#   gstack-ship-receipt result --pr "$PR" --head <final pushed head>
