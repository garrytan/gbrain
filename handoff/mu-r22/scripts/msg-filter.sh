#!/usr/bin/env bash
# git filter-branch --msg-filter: append the round-22 numbers kept in /var/tmp/r22/msgs/<short sha>, and name the
# a4 branch's pre-cherry-pick SHAs by item.
msg=$(cat | sed -e 's/0163364ee4 + test/the M11 fix + test/g' -e 's/Red at 0163364ee4/Red at the M11 fix + this commit/g' -e 's/ccb28aab30 + test/the M12 fix + test/g' -e 's/red at ccb28aab30/red at the M12 fix + this commit/g')
printf '%s\n' "$msg"
for f in /var/tmp/r22/msgs/*; do
  case $GIT_COMMIT in $(basename $f)*) printf '\n'; cat $f;; esac
done
