#!/bin/bash
# bis.sh <listfile> <port> <tag>: run listed files then the rerank file in one bun process (pt.sh env)
L=$1; P=$2; T=$3
cd /code/gbrain-p8
PGURL=postgresql://postgres:postgres@127.0.0.1:$P/${DB:-gbrain_test_pin} bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/addon-72bca24b1c.node /var/tmp/p8/logs/w82fix/bis-$T.log $(sed 's#^#./#' $L) ./test/search-post-rerank-concurrency.test.ts > /dev/null
echo "$T rc=$? $(grep -c '(fail) search op (remote)' /var/tmp/p8/logs/w82fix/bis-$T.log) rerank-fails; $(grep -E '^ *[0-9]+ fail' /var/tmp/p8/logs/w82fix/bis-$T.log)"
