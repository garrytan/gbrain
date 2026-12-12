#!/usr/bin/env bash
# usage: WT=<scratch-wt> DB=<pg-url> LOGDIR=<dir> item-p.sh <tag> <red-commit> <fix-commit> <fix-patch> <test-file> [arms...]
# red: the test file from <red-commit> run on base 67077c9fcf; green: at fix commit; revert: fix commit with the patch reversed.
export WT=${WT:?set WT to a scratch detached worktree}
cd $WT
tag=$1; red=$2; fix=$3; patch=$4; file=$5; shift 5
arms="$*"
git checkout -q -- . ; git clean -fq -- test src >/dev/null 2>&1
git checkout -q --detach 67077c9fcf || exit 9
git show $red:$file > $file || exit 9
/var/tmp/mu17/s/arms-p.sh $tag-red $file $arms
git checkout -q -- . ; git clean -fq -- test src >/dev/null 2>&1
git checkout -q --detach $fix || exit 9
/var/tmp/mu17/s/arms-p.sh $tag-green $file $arms
git apply -R $patch || { echo "$tag revert apply failed"; exit 8; }
/var/tmp/mu17/s/arms-p.sh $tag-revert $file $arms
git checkout -q -- . ; git clean -fq -- test src >/dev/null 2>&1
echo "$tag ITEMDONE"
