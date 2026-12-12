export WT=/var/tmp/r18/wtB
O1=test/as-preview-secret-learned-review.test.ts; O2=test/as-preview-operator-diagnostics.test.ts; H=test/as-preview-helper-clusters.test.ts
for x in "i1 83572f2f1d $O1" "i3 8f97d9a9d8 $O1" "i9b 2e43b266b0 $O1" "i11 8e66213c7e $O1" \
  "i10a 0c195b79b5 $O2" "i10b d0dd8bd4ac $O2" "i10c 8741c73299 $O2" "i10d c60782eb5c $O2" "i10e 21b1d17913 $O2" "i10f b692057f3a $O2" "i12a f8b9d06e05 $O2" "i12b beb599686e $O2" \
  "h1 d35f61a598 $H" "h3 12c5b75f1b $H" "h4 24137e77dc $H" "h5 e12d251841 $H" "h2 dbae577383 test/as-preview-read-scope-floor.test.ts" "h3b c195595778 test/as-preview-remote-mark-reads.test.ts"; do
  set -- $x; /var/tmp/r18/item.sh $1 $2 "$3" pglite pg; done
/var/tmp/r18/item.sh rat 6b1af2ab95 test/check-remote-flag-reads.test.ts pglite
echo QUEUE-B-DONE
