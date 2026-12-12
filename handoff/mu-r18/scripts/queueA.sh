export WT=/var/tmp/r18/red
P=test/engine-parity/as-preview-grep-own-entity-timeline.test.ts; X=test/as-preview-cross-source-search-reads.test.ts; C=test/as-preview-pack-core-sources.test.ts
ALL="pglite pg embedded served config"
/var/tmp/r18/item.sh i2 685f08888f "$P" $ALL
/var/tmp/r18/item.sh i4 c63c550554 "$P $X" $ALL
/var/tmp/r18/item.sh i5 271c2cd252 "$P" $ALL
/var/tmp/r18/item.sh i6 52885b4433 "$P $C" $ALL
/var/tmp/r18/item.sh i7 f69483209d "$P $X" $ALL
/var/tmp/r18/item.sh i8 77077c9a01 "$X" pglite pg
/var/tmp/r18/item.sh i9a fd63e0e503 "$P" $ALL
echo QUEUE-A-DONE
