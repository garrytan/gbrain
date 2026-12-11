#!/usr/bin/env bash
# usage: at.sh <tag> <src-commit> <test-commit> <test-file> [arms...]   run the test file of test-commit on src-commit's tree
cd /var/tmp/wt-mu16
tag=$1; src=$2; tc=$3; file=$4; shift 4
git clean -fq -- test >/dev/null 2>&1; git checkout -q -- .
git checkout -q --detach $src || exit 9
git show $tc:$file > $file
/var/tmp/mu16/arms.sh $tag $file "$@"
rm -f $file; git checkout -q -- .
