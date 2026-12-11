#!/usr/bin/env bash
# usage: item.sh <tag> <red-commit|-> <fix-commit> <fix-patch> <test-file> [arms...]
# red: test at red commit; green: at fix commit; revert: fix commit with the patch reversed.
cd /var/tmp/wt-mu16
tag=$1; red=$2; fix=$3; patch=$4; file=$5; shift 5
arms="$*"
git clean -fq -- test/engine-parity test >/dev/null 2>&1
git checkout -q -- . 
if [ "$red" != "-" ]; then git checkout -q --detach $red || exit 9; /var/tmp/mu16/arms.sh $tag-red $file $arms; fi
git checkout -q --detach $fix || exit 9
/var/tmp/mu16/arms.sh $tag-green $file $arms
git apply -R $patch || { echo "$tag revert apply failed"; exit 8; }
/var/tmp/mu16/arms.sh $tag-revert $file $arms
git checkout -q -- .
echo "$tag ITEMDONE"
